//! smoke_search.rs — runs the same searches and file lists on a folder of this computer and on one
//! of a server, and checks that a stopped search leaves nothing on the server
//! - The folder's own name is hostile, and so are names and lines inside it
//! - Without the config keys of the test server, each case runs on this computer alone

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    ops::Range,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    process::Command,
    time::{Duration, Instant},
};

use folder_source::{
    EntryPath, Error, FolderSource, LineMatch, MAX_LINE_BYTE_COUNT, SearchQuery, TextSearch,
};
use ssh_connection::{HostAddress, LoginEvent, ServerCommand, SshConnection, SshFiles, SshOptions};
use tempfile::TempDir;
use tokio::{sync::Semaphore, time::sleep};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The server drops new logins at random once 10 are unfinished, and other test files log in too
static LOGIN_ROOM: Semaphore = Semaphore::const_new(3);

/// The name of the open folder, which would run a command if any shell read it
const FOLDER_NAME: &str = "o \"p\" $(touch pwned) 'q';\n*";

/// Fills the folder `$1` with the files of the cases
const FILL_SCRIPT: &str = r#"set -e
mkdir -p "$1"
cd "$1"
mkdir -p "a b" node_modules .git sub
printf 'a cat\nThe CAT sat\nlast cat' > "a b/x 'q' \$(touch pwned).txt"
printf '%s\n' '$(touch pwned) ; `touch pwned` -e --help * \ "q"' > sub/hostile.txt
printf 'cat\0x\n' > binary.dat
printf 'cat\n' > node_modules/n.txt
printf 'cat\n' > .git/g
printf 'cat\n' > .folio-abc.tmp
printf 'crlf cat\r\n' > ./-dash.txt
printf 'Đường CÁT\n' > unicode.txt
printf '%0800d cat %0800d\n' 0 0 > long.txt
printf 'cat\n' > "$(printf 'new\nline.txt')"
ln -s sub link_dir
ln -s -- -dash.txt link_file
"#;

/// Counts the `find` and `grep` programs whose arguments hold `$1`
const COUNT_SCRIPT: &str = r#"n=0
for p in /proc/[0-9]*; do
  c=$(tr '\0' ' ' 2>/dev/null <"$p/cmdline")
  case $c in "find . "*"$1"*|"grep "*"$1"*|*"/grep "*"$1"*) n=$((n+1)) ;; esac
done
echo $n"#;

/// A `grep` that knows what `$1` of the forced command leaves it, such as that of BusyBox
const FAKE_GREP: &str = r#"#!/bin/sh
for a; do
  case $a in
    -e) break ;;
    -*P*) echo "grep: unrecognized option" >&2; exit 2 ;;
    --null|-*[ZI]*) [ "$(cat "$(dirname "$0")/mode")" = busybox ] && exit 2 ;;
  esac
done
exec /usr/bin/grep "$@"
"#;

/// Every command of the test key runs with the fake `grep` first in the path
const FORCED_SCRIPT: &str = r#"case $SSH_ORIGINAL_COMMAND in
  *sftp-server*) exec /usr/lib/openssh/sftp-server ;;
  *) PATH="$1:$PATH" exec /bin/sh -c "$SSH_ORIGINAL_COMMAND" ;;
esac
"#;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// What a match holds, in a shape that is easy to compare
type Found = (String, u64, String, Vec<Range<usize>>);

/// One login to the test server, with a folder made for one test
struct Server {
    temp: TempDir,
    port: String,
    password: String,
    connection: SshConnection,
    /// Holds the open folder, so a case can see what appears beside it
    outer: String,
}

impl Server {
    /// - Reads the config keys, logs in, and makes a temporary folder on the server
    ///
    /// # Arguments
    /// - `test`: the name of the test, for the skip line
    ///
    /// # Returns
    /// - the server, or `None` when it is not configured
    ///
    /// # Example
    /// - Input: a machine with an empty `.env`
    /// - Output: `None`, and the line `test_skipped`
    async fn open(test: &str) -> Option<Self> {
        sysconf::init_logging();
        let key_list = ["FOLIO_TEST_SSH_PORT", "FOLIO_TEST_SSH_PASSWORD"].map(sysconf::conf);
        if let [Ok(port), Ok(password)] = key_list {
            let temp = tempfile::tempdir().expect("a temporary folder should be made");
            let connection = make_connection(&temp, port, password, "none").await;
            let mut server = Self {
                temp,
                port: port.to_owned(),
                password: password.to_owned(),
                connection,
                outer: String::new(),
            };
            server.outer = server.run("printf %s \"$(mktemp -d)\"", &[]).await;
            Some(server)
        } else {
            tracing::warn!(test, reason = "no_test_server", "test_skipped");
            None
        }
    }

    /// - Runs a shell script that must succeed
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
            .run_command(&command, 1024 * 1024)
            .await
            .expect("the command should run");
        assert_eq!(output.exit_code, Some(0), "it should succeed: {output:?}");
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    /// - Waits until the programs that hold a text in their arguments are as many as expected
    ///
    /// # Arguments
    /// - `text`: the text, such as a search pattern
    /// - `is_wanted`: says whether a count is the awaited one
    ///
    /// # Returns
    /// - the last count, after at most 5 seconds
    ///
    /// # Example
    /// - Input: a pattern of a stopped search, and a check for `0`
    /// - Output: `0`
    async fn wait_for_count(&self, text: &str, is_wanted: fn(u32) -> bool) -> u32 {
        let start = Instant::now();
        loop {
            let count: u32 = self
                .run(COUNT_SCRIPT, &[text])
                .await
                .trim()
                .parse()
                .expect("a count should be printed");
            if is_wanted(count) || start.elapsed() > Duration::from_secs(5) {
                break count;
            }
            sleep(Duration::from_millis(100)).await;
        }
    }

    /// - Deletes the folder of the test, and ends the login
    ///
    /// # Example
    /// - Input: a test that is done
    /// - Output: nothing of it is left on the server
    async fn close(self) {
        self.run("rm -rf -- \"$1\"", &[&self.outer]).await;
        self.connection.close().await;
    }
}

/// - Logs in to the test server, with a small script in place of Folio that answers the questions
///
/// # Arguments
/// - `temp`: the folder for the SSH files
/// - `port`: the port of the server
/// - `password`: the password of the test account
/// - `key`: the path of a key without a passphrase, or `none`
///
/// # Returns
/// - an open connection
///
/// # Example
/// - Input: the port and password of the test server, and `none`
/// - Output: a connection that needed no operator
async fn make_connection(temp: &TempDir, port: &str, password: &str, key: &str) -> SshConnection {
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
    let settings = path("config");
    fs::write(
        &settings,
        format!(
            "Host web\n  HostName 127.0.0.1\n  Port {port}\n  User folio\n  IdentityFile {key}\n  \
             IdentityAgent none\n  IdentitiesOnly yes\n"
        ),
    )
    .expect("the settings should be written");
    let connection = SshConnection::new(
        HostAddress::parse("web").expect("the host should be accepted"),
        SshOptions {
            helper_program,
            files: SshFiles::for_test(&path("known_hosts"), &settings)
                .expect("a temporary path should be plain"),
        },
    );
    let _place = LOGIN_ROOM.acquire().await.expect("the room should be open");
    let mut login = connection.log_in().await.expect("the login should start");
    while !matches!(
        login.next_event().await.expect("the login should go on"),
        LoginEvent::Connected
    ) {}
    connection
}

/// - Makes the folder of the cases on this computer
///
/// # Returns
/// - the temporary folder around it, and the open folder
///
/// # Example
/// - Input: no value
/// - Output: a source whose folder holds the files of `FILL_SCRIPT`
async fn local_folder() -> (TempDir, PathBuf, FolderSource) {
    let outer = tempfile::tempdir().expect("a temporary folder should be made");
    let folder = outer.path().join(FOLDER_NAME);
    let is_filled = Command::new("/bin/bash")
        .args(["-c", FILL_SCRIPT, "fill"])
        .arg(&folder)
        .status()
        .expect("the shell should start")
        .success();
    assert!(is_filled, "the folder should be filled");
    let source = FolderSource::open_local(&folder)
        .await
        .expect("the folder should open");
    (outer, folder, source)
}

/// - Makes the folder of the cases on the server
///
/// # Arguments
/// - `server`: the test server
///
/// # Returns
/// - the open folder
///
/// # Example
/// - Input: a server
/// - Output: a source whose folder holds the files of `FILL_SCRIPT`
async fn server_folder(server: &Server) -> FolderSource {
    let folder = format!("{}/{FOLDER_NAME}", server.outer);
    server.run(FILL_SCRIPT, &[&folder]).await;
    FolderSource::open_remote(&server.connection, &folder)
        .await
        .expect("the folder should open")
}

/// - Makes a query
///
/// # Arguments
/// - `pattern`: the pattern
/// - `flags`: holds `c` when the case counts, and `r` for a regular expression
///
/// # Returns
/// - the query
///
/// # Example
/// - Input: `cat` and `c`
/// - Output: a plain search that tells `cat` from `CAT`
fn query(pattern: &str, flags: &str) -> SearchQuery {
    SearchQuery {
        pattern: pattern.to_owned(),
        is_case_sensitive: flags.contains('c'),
        is_regex: flags.contains('r'),
    }
}

/// - Reads a search to its end
///
/// # Arguments
/// - `search`: the running search
///
/// # Returns
/// - every match, sorted by path and line
///
/// # Example
/// - Input: a search for `sat`
/// - Output: the one line `The CAT sat`
async fn collect(mut search: TextSearch) -> Vec<LineMatch> {
    let mut match_list = Vec::new();
    while let Some(line_match) = search.next_match().await {
        match_list.push(line_match.expect("the search should go on"));
    }
    match_list.sort_by(|left, right| {
        (&left.path, left.line_number).cmp(&(&right.path, right.line_number))
    });
    match_list
}

/// - Searches a folder, and gives each match in a shape that is easy to compare
///
/// # Arguments
/// - `source`: the folder
/// - `query`: what to search for
///
/// # Returns
/// - path, line number, line, and marked places of each match
///
/// # Example
/// - Input: a search for `sat`
/// - Output: `("a b/…", 2, "The CAT sat", [8..11])`
async fn find(source: &FolderSource, query: &SearchQuery) -> Vec<Found> {
    let search = source.search(query).await.expect("the search should start");
    collect(search)
        .await
        .into_iter()
        .map(|found| {
            (
                found.path.as_str().to_owned(),
                found.line_number,
                found.line_text,
                found.range_list,
            )
        })
        .collect()
}

/// - Gives the file and line of each match
///
/// # Arguments
/// - `found_list`: the matches
///
/// # Returns
/// - such as `sub/hostile.txt:1`
///
/// # Example
/// - Input: one match on line 2 of `a.md`
/// - Output: `["a.md:2"]`
fn places(found_list: &[Found]) -> Vec<String> {
    found_list
        .iter()
        .map(|(path, line_number, ..)| format!("{path}:{line_number}"))
        .collect()
}

//////////////////////////////////////////////////////////////////////
// SEARCH TESTS
//////////////////////////////////////////////////////////////////////

/// - A folder of this computer and one of a server give the same matches, for plain and hostile
///   patterns, and nothing in a name or pattern runs
///
/// # Example
/// - Input: searches such as `cat` and `$(touch pwned)`
/// - Output: the run logs `searched` for each, with the same lines on both machines
#[tokio::test(flavor = "multi_thread")]
async fn local_and_server_search_agree() {
    sysconf::init_logging();
    let (outer, folder, local) = local_folder().await;
    let server = Server::open("local_and_server_search_agree").await;
    let remote = match &server {
        Some(server) => Some(server_folder(server).await),
        None => None,
    };
    let name = "a b/x 'q' $(touch pwned).txt";
    let dash_and_lines = [
        "-dash.txt:1".to_owned(),
        format!("{name}:1"),
        format!("{name}:2"),
        format!("{name}:3"),
        "long.txt:1".to_owned(),
        "new\nline.txt:1".to_owned(),
    ];
    let hostile = vec!["sub/hostile.txt:1".to_owned()];
    let case_list: [(SearchQuery, Vec<String>); 14] = [
        (query("cat", ""), dash_and_lines.to_vec()),
        (query("CAT", "c"), vec![format!("{name}:2")]),
        (
            query("c[a]t$", "r"),
            vec![
                format!("{name}:1"),
                format!("{name}:3"),
                "new\nline.txt:1".to_owned(),
            ],
        ),
        (query("cát", ""), vec!["unicode.txt:1".to_owned()]),
        (query("đường", "r"), vec!["unicode.txt:1".to_owned()]),
        (query("$(touch pwned)", ""), hostile.clone()),
        (query("`touch pwned`", "c"), hostile.clone()),
        (query("-e", ""), hostile.clone()),
        (query("--help", ""), hostile.clone()),
        (query("*", ""), hostile.clone()),
        (query("\\ \"q\"", ""), hostile.clone()),
        (query("; `", ""), hostile.clone()),
        (query("' $(", ""), Vec::new()),
        (query("no such words", "r"), Vec::new()),
    ];
    for (query, expected_list) in case_list {
        let local_list = find(&local, &query).await;
        tracing::info!(pattern = %query.pattern, count = local_list.len(), "searched");
        assert_eq!(
            places(&local_list),
            expected_list,
            "local lines of {:?}",
            query.pattern
        );
        if let Some(remote) = &remote {
            assert_eq!(
                find(remote, &query).await,
                local_list,
                "the server gives the same for {:?}",
                query.pattern
            );
        }
    }
    let long = collect(
        local
            .search(&query("cat", ""))
            .await
            .expect("the search should start"),
    )
    .await
    .into_iter()
    .find(|found| found.path.as_str() == "long.txt")
    .expect("the long line should match");
    tracing::info!(length = long.line_text.len(), range_list = ?long.range_list, "long_line");
    assert!(long.is_cut_before && long.is_cut_after, "it is a part");
    assert!(long.line_text.len() <= MAX_LINE_BYTE_COUNT, "it is short");
    assert_eq!(
        &long.line_text[long.range_list[0].clone()],
        "cat",
        "the match is in sight"
    );
    assert!(
        !outer.path().join("pwned").exists() && !folder.join("pwned").exists(),
        "nothing ran on this computer"
    );
    if let Some(server) = server {
        let found = server
            .run("find \"$1\" \"$HOME\" -name pwned -print", &[&server.outer])
            .await;
        assert_eq!(found, "", "nothing ran on the server");
        server.close().await;
    }
}

/// - A pattern that cannot be used is a message, and a pattern that only the server understands
///   gives lines with no marked place
///
/// # Example
/// - Input: `a(`, then `c(?=at)`
/// - Output: `Error::BadPattern`, then matches on the server alone
#[tokio::test(flavor = "multi_thread")]
async fn bad_patterns_are_messages() {
    sysconf::init_logging();
    let (_outer, _folder, local) = local_folder().await;
    let server = Server::open("bad_patterns_are_messages").await;
    let mut source_list = vec![("local", local)];
    if let Some(server) = &server {
        source_list.push(("server", server_folder(server).await));
    }
    for (machine, source) in &source_list {
        for pattern in ["a(", "[a", "x{2,1}", "", "a\nb", "a\0b"] {
            let outcome = source.search(&query(pattern, "r")).await;
            tracing::info!(machine, pattern, outcome = ?outcome.as_ref().err(), "bad_pattern");
            assert!(
                matches!(&outcome, Err(Error::BadPattern { reason }) if !reason.is_empty()),
                "{machine}: {pattern:?} should be a message"
            );
        }
        let ahead = source.search(&query("c(?=at)", "r")).await;
        match *machine {
            "local" => assert!(
                matches!(ahead, Err(Error::BadPattern { .. })),
                "this computer has no look-ahead"
            ),
            _ => {
                let search = ahead.expect("the server has look-ahead");
                assert!(!search.uses_extended_patterns(), "it is Perl-style");
                let match_list = collect(search).await;
                assert!(!match_list.is_empty(), "lines should be found");
                assert!(
                    match_list.iter().all(|found| found.range_list.is_empty()),
                    "no place is marked"
                );
            }
        }
    }
    if let Some(server) = server {
        server.close().await;
    }
}

/// - The file list of a folder of this computer and of a server is the same
///
/// # Example
/// - Input: the folder of the cases
/// - Output: every ordinary file outside the folders that are left out, sorted
#[tokio::test(flavor = "multi_thread")]
async fn file_lists_agree() {
    sysconf::init_logging();
    let (_outer, _folder, local) = local_folder().await;
    let server = Server::open("file_lists_agree").await;
    let expected_list = [
        "-dash.txt",
        "a b/x 'q' $(touch pwned).txt",
        "binary.dat",
        "long.txt",
        "new\nline.txt",
        "sub/hostile.txt",
        "unicode.txt",
    ];
    let mut source_list = vec![local];
    if let Some(server) = &server {
        source_list.push(server_folder(server).await);
    }
    for source in &source_list {
        let file_list = source
            .list_files()
            .await
            .expect("the files should be listed");
        tracing::info!(
            host = source.host(),
            count = file_list.path_list.len(),
            "files_listed"
        );
        let path_list: Vec<&str> = file_list.path_list.iter().map(EntryPath::as_str).collect();
        assert_eq!(path_list, expected_list, "every file, sorted");
        assert!(!file_list.is_cut, "the list is whole");
    }
    if let Some(server) = server {
        server.close().await;
    }
}

/// - A search of a folder that is gone fails, and does not look like a search without a match
///
/// # Example
/// - Input: a folder that was deleted after it was opened
/// - Output: `Error::NotFound` from the search and the file list
#[tokio::test(flavor = "multi_thread")]
async fn gone_folder_is_an_error() {
    sysconf::init_logging();
    let (outer, _folder, local) = local_folder().await;
    let server = Server::open("gone_folder_is_an_error").await;
    let mut source_list = vec![local];
    if let Some(server) = &server {
        source_list.push(server_folder(server).await);
    }
    drop(outer);
    if let Some(server) = &server {
        server.run("rm -rf -- \"$1\"", &[&server.outer]).await;
    }
    for source in &source_list {
        let search = source.search(&query("cat", "")).await;
        let file_list = source.list_files().await;
        tracing::info!(search = ?search.as_ref().err(), list = ?file_list, "gone_folder");
        assert!(
            matches!(search, Err(Error::NotFound { .. })),
            "the search should fail"
        );
        assert!(
            matches!(file_list, Err(Error::NotFound { .. })),
            "the list should fail"
        );
    }
    if let Some(server) = server {
        server.close().await;
    }
}

/// - Dropping a search ends its `find` and `grep` on the server, and so does the end of the login
///
/// # Example
/// - Input: searches over 2,000 links to a large file, which would take far longer than the test
/// - Output: the run logs `search_stopped` with no program left
#[tokio::test(flavor = "multi_thread")]
async fn stopped_search_leaves_nothing_on_the_server() {
    let test = "stopped_search_leaves_nothing_on_the_server";
    let Some(server) = Server::open(test).await else {
        return;
    };
    let folder = format!("{}/big", server.outer);
    server
        .run(
            "mkdir \"$1\" && cd \"$1\" && seq 1 1000000 | sed 's/^/many-lines /' > 0 && i=0 && \
             while [ $i -lt 2000 ]; do i=$((i+1)); ln 0 $i; done",
            &[&folder],
        )
        .await;
    let source = FolderSource::open_remote(&server.connection, &folder)
        .await
        .expect("the folder should open");
    let marker = format!("folio-stop-{}", std::process::id());

    let search = source
        .search(&query(&marker, "r"))
        .await
        .expect("the search should start");
    let running = server.wait_for_count(&marker, |count| count > 0).await;
    assert!(running > 0, "the server should be searching");
    drop(search);
    let left = server.wait_for_count(&marker, |count| count == 0).await;
    tracing::info!(running, left, "search_stopped");
    assert_eq!(left, 0, "a dropped search leaves no program");

    // a reader that has enough stops while the server still has lines on the way
    let mut search = source
        .search(&query("many-lines", ""))
        .await
        .expect("the search should start");
    for _ in 0..3 {
        let found = search.next_match().await;
        assert!(matches!(found, Some(Ok(_))), "a line should arrive");
    }
    let running = server.wait_for_count("many-lines", |count| count > 0).await;
    assert!(running > 0, "the server should be searching");
    drop(search);
    let left = server
        .wait_for_count("many-lines", |count| count == 0)
        .await;
    tracing::info!(running, left, "full_search_stopped");
    assert_eq!(left, 0, "a search with lines on the way leaves no program");

    // the window closes: a second login searches, and its end stops the search
    let other = make_connection(&server.temp, &server.port, &server.password, "none").await;
    let other_source = FolderSource::open_remote(&other, &folder)
        .await
        .expect("the folder should open");
    let mut search = other_source
        .search(&query(&marker, ""))
        .await
        .expect("the search should start");
    let running = server.wait_for_count(&marker, |count| count > 0).await;
    assert!(running > 0, "the server should be searching");
    other.close().await;
    let outcome = search.next_match().await;
    let left = server.wait_for_count(&marker, |count| count == 0).await;
    tracing::info!(running, left, outcome = ?outcome, "search_stopped");
    assert!(
        matches!(outcome, Some(Err(Error::ConnectionLost { .. }))),
        "the search should say that the connection is gone"
    );
    assert_eq!(left, 0, "a closed login leaves no program");
    server.close().await;
}

/// - A server whose `grep` has no Perl-style patterns takes the extended ones and says so, also when
///   its `grep` cannot put a zero byte after a name
///
/// # Example
/// - Input: a test key whose commands find a `grep` like that of BusyBox
/// - Output: the same lines as on this computer, and `uses_extended_patterns`
#[tokio::test(flavor = "multi_thread")]
async fn server_without_perl_patterns_falls_back() {
    let test = "server_without_perl_patterns_falls_back";
    let Some(server) = Server::open(test).await else {
        return;
    };
    let (_outer, _folder, local) = local_folder().await;
    let key = server.temp.path().join("key");
    let is_key_made = Command::new("/usr/bin/ssh-keygen")
        .args(["-q", "-t", "ed25519", "-N", "", "-C", "", "-f"])
        .arg(&key)
        .status()
        .expect("ssh-keygen should start")
        .success();
    assert!(is_key_made, "the key should be made");
    let public_key =
        fs::read_to_string(key.with_extension("pub")).expect("the public key should be there");
    let tools = format!("{}/tools", server.outer);
    server
        .run(
            "mkdir \"$1\" && printf %s \"$2\" > \"$1/grep\" && chmod 700 \"$1/grep\" && \
             printf %s \"$3\" > \"$1/forced.sh\"",
            &[&tools, FAKE_GREP, FORCED_SCRIPT],
        )
        .await;
    server
        .run(
            "mkdir -p -m 700 ~/.ssh && exec 9>~/.ssh/test_lock && flock 9 && \
             f=~/.ssh/authorized_keys && touch $f && \
             printf 'command=\"sh %s/forced.sh %s\" %s\\n' \"$1\" \"$1\" \"$2\" >> $f && \
             chmod 600 $f",
            &[&tools, public_key.trim()],
        )
        .await;
    let folder = format!("{}/{FOLDER_NAME}", server.outer);
    server.run(FILL_SCRIPT, &[&folder]).await;
    let connection = make_connection(
        &server.temp,
        &server.port,
        &server.password,
        &key.display().to_string(),
    )
    .await;
    let source = FolderSource::open_remote(&connection, &folder).await;

    let mut outcome_list = Vec::new();
    for mode in ["busybox", "no_perl"] {
        server
            .run("printf %s \"$2\" > \"$1/mode\"", &[&tools, mode])
            .await;
        let source = source.as_ref().expect("the folder should open");
        for query in [query("cat", ""), query("c[a]t$", "r"), query("*", "")] {
            let search = source
                .search(&query)
                .await
                .expect("the search should start");
            let is_extended = search.uses_extended_patterns();
            let found_list: Vec<Found> = collect(search)
                .await
                .into_iter()
                .map(|found| {
                    (
                        found.path.as_str().to_owned(),
                        found.line_number,
                        found.line_text,
                        found.range_list,
                    )
                })
                .collect();
            tracing::info!(mode, pattern = %query.pattern, is_extended, count = found_list.len(), "searched");
            outcome_list.push((mode, query, is_extended, found_list));
        }
        let bad = source.search(&query("a(", "r")).await;
        assert!(
            matches!(bad, Err(Error::BadPattern { .. })),
            "{mode}: an unfinished pattern is a message"
        );
    }
    server
        .run(
            "exec 9>~/.ssh/test_lock && flock 9 && f=~/.ssh/authorized_keys && \
             { grep -vF -- \"$1\" $f > $f.new; cat $f.new > $f; rm $f.new; }",
            &[public_key.trim()],
        )
        .await;
    connection.close().await;
    server.close().await;
    for (mode, query, is_extended, found_list) in outcome_list {
        assert_eq!(
            is_extended, query.is_regex,
            "{mode}: only patterns are reduced"
        );
        assert_eq!(
            found_list,
            find(&local, &query).await,
            "{mode}: the lines of {:?}",
            query.pattern
        );
    }
}
