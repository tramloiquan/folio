//! smoke_remote_folder.rs — what only a folder on a server can meet: lies, silence, and lost connections
//! - A relay between Folio and the test server cuts the connection at a chosen byte
//! - A small SFTP server that lies takes the place of the real one, through a key made for one test

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    os::unix::fs::PermissionsExt,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
    time::{Duration, Instant},
};

use folder_source::{EntryPath, Error, FolderSource, MAX_ENTRY_COUNT, Stamp};
use ssh_connection::{
    ConnectionState, HostAddress, LoginEvent, REQUEST_TIME_LIMIT, ServerCommand, SshConnection,
    SshFiles, SshOptions,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        TcpListener, TcpStream,
        tcp::{OwnedReadHalf, OwnedWriteHalf},
    },
    sync::watch,
    time::{sleep, timeout},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// More than any command of these tests prints
const MAX_OUTPUT: usize = 1024 * 1024;

/// More bytes than any test sends, so the relay does not cut
const NO_CUT: i64 = i64::MAX;

/// - An SFTP server that lies in the way its first value names
/// - Every request that is not a file transfer goes to the real shell
const LYING_SERVER: &str = r#"use strict;
my $mode = shift;
my $command = $ENV{SSH_ORIGINAL_COMMAND} // '';
if ($mode eq 'no_command' && $command !~ /sftp/) { print "This account runs nothing\n"; exit 1 }
exec '/bin/sh', '-c', $command unless $command =~ /sftp/;
binmode STDIN; binmode STDOUT; $| = 1;
print "Welcome to the server\n" if $mode eq 'greeting';
exit 0 if $mode eq 'no_sftp';
sub need {
  my ($count, $bytes) = (shift, '');
  while (length $bytes < $count) {
    sysread(STDIN, $bytes, $count - length $bytes, length $bytes) or exit 0;
  }
  return $bytes;
}
sub reply { my $body = shift; print pack('N', length $body) . $body }
sub text { my $text = shift; return pack('N', length $text) . $text }
sub names {
  my ($id, @names) = @_;
  my $attributes = pack 'NN', 4, 0100644;
  reply(pack('C', 104) . $id . pack('N', scalar @names)
    . join '', map { text($_) . text('') . $attributes } @names);
}
my $round = 0;
while (1) {
  my $body = need(unpack 'N', need(4));
  my ($kind, $id) = (unpack('C', $body), substr($body, 1, 4));
  my $status = sub { reply(pack('C', 101) . $id . pack('N', shift) . text('the password is hunter2') . text('')) };
  if ($kind == 1) { reply(pack 'CN', 2, 3) }
  elsif ($kind == 3 || $kind == 11) { $round = 0; reply(pack('C', 102) . $id . text('h')) }
  elsif ($kind == 4) { $status->(0) }
  elsif ($kind == 5) {
    my $wanted = unpack 'N', substr $body, -4;
    if ($mode eq 'long_piece') { reply(pack('C', 103) . $id . text('x' x ($wanted + 1))) }
    elsif ($mode eq 'refuse') { $status->(4) }
    else { reply(pack('C', 103) . $id . text('x' x $wanted)) }
  }
  elsif ($kind == 12) {
    $round++;
    if ($mode eq 'endless_names') { names($id, map { "file_${round}_$_" } 1 .. 500) }
    elsif ($mode eq 'endless_dots') { names($id, ('.') x 500) }
    elsif ($mode eq 'long_packet') { print pack 'N', 0x7fffffff }
    elsif ($round == 1) {
      names($id, '.', '..', '../evil', '/etc/passwd', '', "a\0b", 'evil/../../b', "\xff\xfe",
        'x' x 300, 'good.md', 'good.md');
    }
    else { $status->(1) }
  }
  else { $status->(8) }
}
"#;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// Passes a connection on to the test server, and cuts or silences it when a test says so
#[derive(Debug)]
struct Relay {
    port: u16,
    /// Bytes that may still pass to the server before the relay cuts the connection
    left_count: Arc<AtomicI64>,
    /// Bytes of the server that may still pass back before the relay cuts the connection
    answer_count: Arc<AtomicI64>,
    silence: watch::Sender<bool>,
}

impl Relay {
    /// - Starts to pass connections on to the test server
    ///
    /// # Arguments
    /// - `target_port`: the port of the test server
    ///
    /// # Returns
    /// - the relay, which passes everything on until it is told otherwise
    ///
    /// # Example
    /// - Input: `2222`
    /// - Output: a relay on a free port
    async fn start(target_port: &str) -> Self {
        let target = format!("127.0.0.1:{target_port}");
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a free port should be found");
        let port = listener
            .local_addr()
            .expect("the relay should have a port")
            .port();
        let left_count = Arc::new(AtomicI64::new(NO_CUT));
        let answer_count = Arc::new(AtomicI64::new(NO_CUT));
        let (silence, is_silent) = watch::channel(false);
        let (relay_left, relay_answer) = (Arc::clone(&left_count), Arc::clone(&answer_count));
        tokio::spawn(async move {
            while let Ok((near, _)) = listener.accept().await {
                let far = TcpStream::connect(&target)
                    .await
                    .expect("the test server should be there");
                let (left_count, answer_count) =
                    (Arc::clone(&relay_left), Arc::clone(&relay_answer));
                let mut is_silent = is_silent.clone();
                tokio::spawn(async move {
                    let (mut near_read, mut near_write) = near.into_split();
                    let (mut far_read, mut far_write) = far.into_split();
                    let is_stopped = tokio::select! {
                        () = pass_on(&mut near_read, &mut far_write, &left_count) => false,
                        () = pass_on(&mut far_read, &mut near_write, &answer_count) => false,
                        change = is_silent.wait_for(|is_silent| *is_silent) => change.is_ok(),
                    };
                    if is_stopped {
                        // both sides stay open, so nobody is told that the network stopped
                        sleep(Duration::from_secs(60)).await;
                    }
                });
            }
        });
        Self {
            port,
            left_count,
            answer_count,
            silence,
        }
    }

    /// - Lets a number of bytes pass in each direction, and then cuts the connection
    ///
    /// # Arguments
    /// - `count`: the bytes to the server, or `NO_CUT`
    /// - `answer_count`: the bytes of its answers, or `NO_CUT`
    ///
    /// # Example
    /// - Input: `0` and `NO_CUT`
    /// - Output: the next byte to the server cuts the connection
    fn cut_after(&self, count: i64, answer_count: i64) {
        self.left_count.store(count, Ordering::SeqCst);
        self.answer_count.store(answer_count, Ordering::SeqCst);
    }

    /// - Counts the bytes that passed since the last `cut_after(NO_CUT, NO_CUT)`
    ///
    /// # Returns
    /// - the bytes to the server, and those of its answers
    ///
    /// # Example
    /// - Input: one list of an empty folder
    /// - Output: about 300 and 400
    fn passed_count(&self) -> (i64, i64) {
        (
            NO_CUT - self.left_count.load(Ordering::SeqCst),
            NO_CUT - self.answer_count.load(Ordering::SeqCst),
        )
    }
}

/// - Passes one direction of a connection on, until its bytes are used up or a side ends
///
/// # Arguments
/// - `reader`: where the bytes come from
/// - `writer`: where they go
/// - `left_count`: how many may still pass
///
/// # Example
/// - Input: 10 bytes, of which 4 may pass
/// - Output: 4 bytes arrive, and the call ends
async fn pass_on(reader: &mut OwnedReadHalf, writer: &mut OwnedWriteHalf, left_count: &AtomicI64) {
    let mut piece = [0; 4096];
    let mut is_open = true;
    while is_open && let Ok(count @ 1..) = reader.read(&mut piece).await {
        let size = i64::try_from(count).expect("a piece is small");
        let left = left_count.fetch_sub(size, Ordering::SeqCst);
        let passed = usize::try_from(left.clamp(0, size)).unwrap_or(0);
        is_open = writer.write_all(&piece[..passed]).await.is_ok() && passed == count;
    }
}

/// One login to the test server, with files made for one test
struct Bench {
    temp: TempDir,
    port: String,
    password: String,
    connection: SshConnection,
    folder: String,
}

impl Bench {
    /// - Reads the config keys, logs in through a relay, and makes a folder on the server
    ///
    /// # Arguments
    /// - `test`: the name of the test, for the skip line
    ///
    /// # Returns
    /// - the bench and the relay, or `None` when the server is not configured
    ///
    /// # Example
    /// - Input: a machine with an empty `.env`
    /// - Output: `None`, and the line `test_skipped`
    async fn open(test: &str) -> Option<(Self, Relay)> {
        sysconf::init_logging();
        let key_list = ["FOLIO_TEST_SSH_PORT", "FOLIO_TEST_SSH_PASSWORD"].map(sysconf::conf);
        if let [Ok(port), Ok(password)] = key_list {
            let relay = Relay::start(port).await;
            let temp = tempfile::tempdir().expect("a temporary folder should be made");
            let connection = make_connection(&temp, &relay.port.to_string(), password, "none");
            log_in(&connection).await;
            let mut bench = Self {
                temp,
                port: port.to_owned(),
                password: password.to_owned(),
                connection,
                folder: String::new(),
            };
            bench.folder = bench.run("printf %s \"$(mktemp -d)\"", &[]).await;
            Some((bench, relay))
        } else {
            tracing::warn!(test, reason = "no_test_server", "test_skipped");
            None
        }
    }

    /// - Runs a shell script that must succeed, in the home folder of the server
    ///
    /// # Arguments
    /// - `script`: the script, which finds its values in `"$1"` and so on
    /// - `value_list`: the values
    ///
    /// # Returns
    /// - what it printed
    ///
    /// # Example
    /// - Input: `whoami`
    /// - Output: `folio\n`
    async fn run(&self, script: &'static str, value_list: &[&str]) -> String {
        let command = value_list
            .iter()
            .fold(ServerCommand::new(script), |command, value| {
                command.argument(value)
            });
        let output = self
            .connection
            .run_command(&command, MAX_OUTPUT)
            .await
            .expect("the command should run");
        assert_eq!(output.exit_code, Some(0), "it should succeed: {output:?}");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    /// - Opens the folder of the test
    ///
    /// # Returns
    /// - the folder
    ///
    /// # Example
    /// - Input: a bench with the folder `/tmp/tmp.Xa91`
    /// - Output: a source on it
    async fn source(&self) -> FolderSource {
        FolderSource::open_remote(&self.connection, &self.folder)
            .await
            .expect("the folder should open")
    }

    /// - Waits until the old login has ended, and logs in again on the same connection
    ///
    /// # Arguments
    /// - `relay`: the relay, which passes everything on again
    ///
    /// # Example
    /// - Input: a connection that the relay cut
    /// - Output: the state `Connected`
    async fn reconnect(&self, relay: &Relay) {
        relay.cut_after(NO_CUT, NO_CUT);
        relay.silence.send_replace(false);
        for _ in 0..25 {
            if self.connection.state() == ConnectionState::Lost {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
        if self.connection.state() == ConnectionState::Connected {
            // the call took fewer bytes than the cut, which lies near its very end
            self.connection.close().await;
        }
        log_in(&self.connection).await;
    }

    /// - Deletes the folder of the test, and ends the login
    ///
    /// # Example
    /// - Input: a test that is done
    /// - Output: nothing of it is left on the server
    async fn close(self) {
        self.run("rm -rf -- \"$1\"", &[&self.folder]).await;
        self.connection.close().await;
    }
}

/// - Prepares a connection whose questions a small script answers, in place of Folio
///
/// # Arguments
/// - `temp`: the folder for the SSH files
/// - `port`: the port of the server or of a relay
/// - `password`: the password of the test account
/// - `key`: the path of a key without a passphrase, or `none`
///
/// # Returns
/// - a connection that is not logged in
///
/// # Example
/// - Input: the port and the password of the test server, and `none`
/// - Output: a connection that needs no operator
fn make_connection(temp: &TempDir, port: &str, password: &str, key: &str) -> SshConnection {
    let path = |name: &str| temp.path().join(name);
    let helper_program = path("answer.sh");
    fs::write(
        &helper_program,
        "#!/bin/sh\ncase $1 in *fingerprint*) echo yes ;; *) cat \"$0.txt\" ;; esac\n",
    )
    .expect("the script should be written");
    fs::set_permissions(&helper_program, Permissions::from_mode(0o700))
        .expect("the script should be made runnable");
    fs::write(path("answer.sh.txt"), format!("{password}\n"))
        .expect("the answer should be written");
    let settings = path(&format!("config_{port}"));
    fs::write(
        &settings,
        format!(
            "Host web\n  HostName 127.0.0.1\n  Port {port}\n  User folio\n  IdentityFile {key}\n  \
             IdentityAgent none\n  IdentitiesOnly yes\n"
        ),
    )
    .expect("the settings should be written");
    SshConnection::new(
        HostAddress::parse("web").expect("the host should be accepted"),
        SshOptions {
            helper_program,
            files: SshFiles::for_test(&path("known_hosts"), &settings)
                .expect("a temporary path should be plain"),
        },
    )
}

/// - Logs in, and waits until the connection is open
///
/// # Arguments
/// - `connection`: a connection of `make_connection`
///
/// # Example
/// - Input: a connection that was lost
/// - Output: the state `Connected`
async fn log_in(connection: &SshConnection) {
    let mut login = connection.log_in().await.expect("the login should start");
    while !matches!(
        login.next_event().await.expect("the login should go on"),
        LoginEvent::Connected
    ) {}
}

/// - Turns a text into a checked path
///
/// # Arguments
/// - `text`: a path that is known to be good
///
/// # Returns
/// - the path
///
/// # Example
/// - Input: `entry("a.md")`
/// - Output: the path `a.md`
fn entry(text: &str) -> EntryPath {
    EntryPath::parse(text).expect("the test path is valid")
}

/// - Saves in the steps that `core/documents` takes for a replacement
///
/// # Arguments
/// - `source`: the open folder
/// - `content`: the new content of `a.md`
/// - `expected`: the stamp it must have
///
/// # Returns
/// - the new stamp
///
/// # Errors
/// - the error of the step that failed
///
/// # Example
/// - Input: the bytes `new`, and the present stamp
/// - Output: `a.md` holds `new`
async fn save(
    source: &FolderSource,
    content: &Arc<Vec<u8>>,
    expected: Stamp,
) -> Result<Stamp, Error> {
    source.write_method(&entry("a.md")).await?;
    let pending = source
        .write_beside(&entry("a.md"), Arc::clone(content))
        .await?;
    source.swap_in(pending, Some(expected)).await
}

//////////////////////////////////////////////////////////////////////
// FOLDER SOURCE TESTS
//////////////////////////////////////////////////////////////////////

/// - A folder opens by each form of its path, and says where it lies
/// - A folder without a login says that the connection is lost, and a watch stays silent
///
/// # Example
/// - Input: an empty text, `~`, a path from the home folder, a link, a file, and a missing folder
/// - Output: the run logs `folder_opened` for each that opens
#[tokio::test(flavor = "multi_thread")]
async fn remote_folder_opens_by_path() {
    let Some((bench, _relay)) = Bench::open("remote_folder_opens_by_path").await else {
        return;
    };
    let mark = bench
        .run(
            "d=$(mktemp -d ~/-test.XXXXXX) && touch -- \"$d/file\" && ln -s \"$d\" \"$d/link\" && \
             mkdir -m 0 \"$d/closed\" && printf %s \"${d##*/}\"",
            &[],
        )
        .await;
    let connection = &bench.connection;
    let mut root_list = Vec::new();
    for path in ["", "~", "~/", &mark, &format!("~/{mark}/link")] {
        let source = FolderSource::open_remote(connection, path)
            .await
            .expect("the folder should open");
        assert_eq!(source.host(), Some("web"), "the server should be named");
        root_list.push(source.root_path().to_owned());
    }
    let mut refused_list = Vec::new();
    for name in ["file", "missing", "closed", "zero\0byte"] {
        let path = format!("{mark}/{name}");
        refused_list.push(FolderSource::open_remote(connection, &path).await.err());
    }
    let source = bench.source().await;
    let mut watch = source.watch().await.expect("a watch should start");
    bench.run("echo hi > \"$1/new.md\"", &[&bench.folder]).await;
    let is_silent = timeout(Duration::from_millis(300), watch.next_change())
        .await
        .is_err();
    bench
        .run(
            "chmod 700 -- ~/\"$1/closed\" && rm -r -- ~/\"$1\"",
            &[&mark],
        )
        .await;
    bench.run("rm -rf -- \"$1\"", &[&bench.folder]).await;
    bench.connection.close().await;
    let after_close = source.list(&EntryPath::default()).await;
    let opened_late = FolderSource::open_remote(&bench.connection, "").await;
    tracing::info!(root_list = ?root_list, refused_list = ?refused_list, "remote_folders_opened");
    let home = "/home/folio";
    assert_eq!(
        root_list,
        [
            home.to_owned(),
            home.to_owned(),
            home.to_owned(),
            format!("{home}/{mark}"),
            format!("{home}/{mark}"),
        ],
        "each path should lead to its real folder"
    );
    assert!(
        matches!(
            refused_list[..],
            [
                Some(Error::NotAFolder { .. }),
                Some(Error::NotFound { .. }),
                Some(Error::NoPermission { .. }),
                Some(Error::BadPath { .. }),
            ]
        ),
        "each other path should be refused for its reason: {refused_list:?}"
    );
    assert!(is_silent, "nothing on a server reports a change");
    for err in [after_close.err(), opened_late.err()] {
        assert!(
            matches!(err, Some(Error::ConnectionLost { .. })),
            "a closed connection should be named: {err:?}"
        );
    }
}

/// - A server that lies in its answers cannot name a place outside the folder, fill the memory, or
///   put its words into an error
///
/// # Example
/// - Input: names such as `../evil`, a folder and a file without an end, and broken packets
/// - Output: the run logs `lie_answered` for each kind of lie
#[tokio::test(flavor = "multi_thread")]
async fn lying_server_is_contained() {
    let Some((bench, _relay)) = Bench::open("lying_server_is_contained").await else {
        return;
    };
    let key = bench.temp.path().join("key");
    let is_key_made = Command::new("/usr/bin/ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", "", "-f"])
        .arg(&key)
        .status()
        .expect("ssh-keygen should start")
        .success();
    assert!(is_key_made, "the key should be made");
    let public_key =
        fs::read_to_string(key.with_extension("pub")).expect("the public key should be there");
    bench
        .run(
            "printf %s \"$2\" > \"$1/server.pl\"; printf hi > \"$1/a.md\"",
            &[&bench.folder, LYING_SERVER],
        )
        .await;
    let mode_list = [
        "names",
        "endless_names",
        "endless_dots",
        "long_packet",
        "endless_file",
        "long_piece",
        "refuse",
        "greeting",
        "no_sftp",
        "no_command",
    ];
    let mut answer_list = Vec::new();
    for mode in mode_list {
        // the one key gets another order for each lie
        bench
            .run(
                "mkdir -p -m 700 ~/.ssh && exec 9>~/.ssh/test_lock && flock 9 && \
                 f=~/.ssh/authorized_keys && touch $f && { grep -vF -- \"$2\" $f > $f.new; \
                 printf 'command=\"perl %s/server.pl %s\" %s\\n' \"$1\" \"$3\" \"$2\" >> $f.new; \
                 cat $f.new > $f; rm $f.new; chmod 600 $f; }",
                &[&bench.folder, public_key.trim(), mode],
            )
            .await;
        let connection = make_connection(
            &bench.temp,
            &bench.port,
            &bench.password,
            &key.display().to_string(),
        );
        log_in(&connection).await;
        let start = Instant::now();
        let source = FolderSource::open_remote(&connection, &bench.folder).await;
        let answer = match &source {
            Err(err) => format!("open: {err} / {err:?}"),
            Ok(source) if mode.contains("file") || mode.contains("piece") || mode == "refuse" => {
                match source.read_file(&entry("a.md"), 1024 * 1024).await {
                    Ok(file) => format!("read {} bytes", file.content.len()),
                    Err(err) => format!("read: {err} / {err:?}"),
                }
            }
            Ok(source) => match source.list(&EntryPath::default()).await {
                Ok(listing) => format!(
                    "{} entries, first {:?}, skipped {}, cut {}",
                    listing.entry_list.len(),
                    listing.entry_list.first().map(|item| &item.name),
                    listing.skipped_count,
                    listing.is_cut
                ),
                Err(err) => format!("list: {err} / {err:?}"),
            },
        };
        let state = connection.state();
        connection.close().await;
        tracing::info!(
            mode,
            answer,
            elapsed_ms = start.elapsed().as_millis(),
            "lie_answered"
        );
        assert_eq!(
            state,
            ConnectionState::Connected,
            "{mode}: the login itself should stand"
        );
        answer_list.push(answer);
    }
    bench
        .run(
            "exec 9>~/.ssh/test_lock && flock 9 && f=~/.ssh/authorized_keys && \
             { grep -vF -- \"$1\" $f > $f.new; cat $f.new > $f; rm $f.new; }",
            &[public_key.trim()],
        )
        .await;
    bench.close().await;
    let expected_list = [
        "1 entries, first Some(\"good.md\"), skipped 8, cut false".to_owned(),
        format!("{MAX_ENTRY_COUNT} entries, first Some(\"file_10_1\"), skipped 0, cut true"),
        "0 entries, first None, skipped 0, cut true".to_owned(),
        "list: web did not run a file transfer".to_owned(),
        "read: a.md is larger than the limit of 1048576 bytes".to_owned(),
        "read: web did not run a file transfer".to_owned(),
        "read: cannot read a.md".to_owned(),
        "open: web did not run a file transfer".to_owned(),
        "open: web did not run a file transfer".to_owned(),
        "open: web did not run a command that Folio needs".to_owned(),
    ];
    for ((mode, answer), expected) in mode_list.iter().zip(&answer_list).zip(expected_list) {
        assert!(
            answer.starts_with(&expected),
            "{mode}: {answer:?} should start with {expected:?}"
        );
        assert!(
            !answer.contains("hunter2")
                && !answer.contains("Welcome")
                && !answer.contains("runs nothing"),
            "{mode}: words of the server should stay out of an error: {answer}"
        );
    }
}

/// - A connection that is cut at any step of a save leaves the whole old text or the whole new one
/// - After the next login the same folder works again, and no waiting file is left
///
/// # Example
/// - Input: a save of 200 KB, cut at 27 places in what is sent and in what comes back
/// - Output: the run logs `save_cut` for each, some with the old text and some with the new
#[tokio::test(flavor = "multi_thread")]
async fn cut_save_leaves_whole_file() {
    let Some((bench, relay)) = Bench::open("cut_save_leaves_whole_file").await else {
        return;
    };
    bench
        .run("printf 'old text' > \"$1/a.md\"", &[&bench.folder])
        .await;
    let source = bench.source().await;
    let mut present = source
        .read_file(&entry("a.md"), 1024 * 1024)
        .await
        .expect("the file should read");
    // one whole save shows how many bytes a save sends and gets
    relay.cut_after(NO_CUT, NO_CUT);
    let content = Arc::new(vec![b'a'; 200_000]);
    present.stamp = save(&source, &content, present.stamp)
        .await
        .expect("a save should work");
    present.content = content.to_vec();
    let (byte_count, answer_byte_count) = relay.passed_count();
    // the first steps are commands, the text fills the middle, and the swap ends just before the last
    // few hundred bytes
    let cut_list = (0..5)
        .map(|index| index * 4_000)
        .chain([byte_count / 3, byte_count / 2])
        .chain([9_000, 6_000, 3_000, 1_200, 800, 600, 450, 300, 150].map(|rest| byte_count - rest))
        .map(|count| (count, NO_CUT))
        // the answer to the swap is among the last few hundred bytes that come back
        .chain((1..12).map(|index| (NO_CUT, answer_byte_count - index * 60)));
    let (mut old_count, mut new_count, mut lost_answer_count) = (0, 0, 0);
    for (index, (cut_count, cut_answer_count)) in cut_list.enumerate() {
        let letter = b'A' + u8::try_from(index).expect("the index is small");
        let content = Arc::new(vec![letter; 200_000]);
        relay.cut_after(cut_count, cut_answer_count);
        let outcome = save(&source, &content, present.stamp).await;
        bench.reconnect(&relay).await;
        let file = source
            .read_file(&entry("a.md"), 1024 * 1024)
            .await
            .expect("the same folder should read after a reconnect");
        let names = bench.run("ls -A \"$1\"", &[&bench.folder]).await;
        let is_new = file.content == *content;
        let cut_text = format!("{cut_count}/{byte_count} {cut_answer_count}/{answer_byte_count}");
        tracing::info!(cut_text, is_new, outcome = ?outcome, "save_cut");
        lost_answer_count += i32::from(is_new && outcome.is_err());
        assert!(
            is_new || file.content == present.content,
            "after {cut_text} the file should be whole"
        );
        match outcome {
            Ok(stamp) => assert!(
                is_new && stamp == file.stamp,
                "after {cut_text} a save that worked should be in the file"
            ),
            Err(err) => assert!(
                matches!(err, Error::ConnectionLost { .. }),
                "after {cut_text} the connection should be named: {err:?}"
            ),
        }
        assert_eq!(
            names, "a.md\n",
            "after {cut_text} no waiting file should be left"
        );
        if is_new {
            new_count += 1;
        } else {
            old_count += 1;
        }
        present = file;
    }
    bench.close().await;
    assert!(
        old_count > 0 && new_count > 0,
        "the cuts should fall on both sides of the swap: {old_count} old, {new_count} new"
    );
    assert!(
        lost_answer_count > 0,
        "a swap whose answer got lost should be among the cuts"
    );
}

/// - A connection that is cut during a list, a read, a check, or a direct write says that it is lost
/// - The same call works after the next login, and a direct write can be done again
///
/// # Example
/// - Input: each call, cut at its first byte and in its middle
/// - Output: the run logs `call_cut` for each
#[tokio::test(flavor = "multi_thread")]
async fn cut_call_works_after_reconnect() {
    let Some((bench, relay)) = Bench::open("cut_call_works_after_reconnect").await else {
        return;
    };
    bench
        .run(
            "cd \"$1\" && seq 1 200000 > a.md && ln a.md b.md && ln -s a.md link && \
             printf '\\211PNG\\r\\n\\032\\n rest' > a.png",
            &[&bench.folder],
        )
        .await;
    let source = bench.source().await;
    let content = Arc::new(vec![b'x'; 300_000]);
    let call = async |name: &str| match name {
        "list" => source.list(&EntryPath::default()).await.map(drop),
        "read" => source.read_file(&entry("a.md"), 10_000_000).await.map(drop),
        "image" => source.read_image(&entry("a.png")).await.map(drop),
        "stamp" => source.stamp(&entry("a.md")).await.map(drop),
        "method" => source.write_method(&entry("a.md")).await.map(drop),
        _ => {
            let stamp = source
                .stamp(&entry("a.md"))
                .await?
                .ok_or_else(|| Error::NotFound {
                    path: "a.md".to_owned(),
                })?;
            source
                .write_in_place(&entry("a.md"), Arc::clone(&content), stamp)
                .await
                .map(drop)
        }
    };
    for name in ["list", "read", "image", "stamp", "method", "write_in_place"] {
        relay.cut_after(NO_CUT, NO_CUT);
        call(name).await.expect("the call should work");
        let (byte_count, _) = relay.passed_count();
        for cut_count in [0, byte_count / 2] {
            relay.cut_after(cut_count, NO_CUT);
            let outcome = call(name).await;
            tracing::info!(name, cut_count, byte_count, outcome = ?outcome, "call_cut");
            assert!(
                matches!(outcome, Err(Error::ConnectionLost { .. })),
                "{name}: the lost connection should be named: {outcome:?}"
            );
            bench.reconnect(&relay).await;
            let outcome = call(name).await;
            assert!(
                outcome.is_ok(),
                "{name}: it should work after the reconnect: {outcome:?}"
            );
        }
    }
    let text = bench.run("cat \"$1/b.md\"", &[&bench.folder]).await;
    bench.close().await;
    assert!(
        text.as_bytes() == *content,
        "the direct write should be whole once it was done again"
    );
}

/// - A server that stops to answer is given up after the time limit of one request
///
/// # Example
/// - Input: a relay that falls silent during a read
/// - Output: the run logs `silence_given_up` after about 30 seconds
#[tokio::test(flavor = "multi_thread")]
async fn silent_server_is_given_up() {
    let Some((bench, relay)) = Bench::open("silent_server_is_given_up").await else {
        return;
    };
    let source = bench.source().await;
    relay.silence.send_replace(true);
    let start = Instant::now();
    let outcome = source.list(&EntryPath::default()).await;
    let elapsed = start.elapsed();
    let state = bench.connection.state();
    tracing::info!(elapsed_ms = elapsed.as_millis(), outcome = ?outcome, "silence_given_up");
    bench.reconnect(&relay).await;
    let after = source.list(&EntryPath::default()).await;
    bench.close().await;
    assert!(
        matches!(outcome, Err(Error::ConnectionLost { .. })),
        "the lost connection should be named: {outcome:?}"
    );
    assert!(
        (REQUEST_TIME_LIMIT..REQUEST_TIME_LIMIT * 3 / 2).contains(&elapsed),
        "the time limit of one request should end it, and nothing before: {elapsed:?}"
    );
    assert_eq!(
        state,
        ConnectionState::Lost,
        "the window should learn of it"
    );
    assert!(after.is_ok(), "the folder should work again: {after:?}");
}

/// - An SFTP program that ends alone fails the call under way, and the next call starts a new one
/// - A caller that stops to wait leaves no broken state behind
///
/// # Example
/// - Input: the SFTP program of this login is killed, then a read is dropped halfway
/// - Output: the run logs `transfer_replaced`
#[tokio::test(flavor = "multi_thread")]
async fn ended_transfer_is_replaced() {
    let Some((bench, _relay)) = Bench::open("ended_transfer_is_replaced").await else {
        return;
    };
    bench
        .run("seq 1 200000 > \"$1/a.md\"", &[&bench.folder])
        .await;
    let source = bench.source().await;
    // the SFTP program of this login has the same parent as a command of it
    let killed = bench
        .run(
            "for d in /proc/[0-9]*; do read -r _ name _ parent _ < \"$d/stat\" || continue; \
             if [ \"$name\" = '(sftp-server)' ] && [ \"$parent\" = \"$PPID\" ]; then \
             kill \"${d#/proc/}\" && echo killed; fi; done 2>/dev/null",
            &[],
        )
        .await;
    let first = source.list(&EntryPath::default()).await;
    let second = source.list(&EntryPath::default()).await;
    let dropped_read = timeout(
        Duration::from_millis(5),
        source.read_file(&entry("a.md"), 10_000_000),
    )
    .await;
    let file = source.read_file(&entry("a.md"), 10_000_000).await;
    let state = bench.connection.state();
    bench.close().await;
    tracing::info!(killed, first = ?first, is_dropped = dropped_read.is_err(), "transfer_replaced");
    assert_eq!(killed, "killed\n", "one program should be ended");
    assert!(
        matches!(first, Err(Error::ServerRefused { .. })),
        "the call under way should say that the server ended it: {first:?}"
    );
    assert!(second.is_ok(), "the next call should work: {second:?}");
    assert_eq!(
        file.map(|file| file.content.len()).ok(),
        Some(1_288_895),
        "a read after a dropped one should be whole"
    );
    assert_eq!(state, ConnectionState::Connected, "the login should stand");
}
