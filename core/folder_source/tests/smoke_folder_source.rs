//! smoke_folder_source.rs — runs the same cases on a folder of this computer and on one of a server
//! - Files are prepared and checked by shell commands on the machine that holds the folder
//! - Without the config keys of the test server, each case runs on this computer alone

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    os::unix::fs::PermissionsExt,
    process::Command,
    sync::Arc,
};

use folder_source::{
    EntryKind, EntryPath, Error, FolderSource, ImageType, MAX_ENTRY_COUNT, MAX_IMAGE_BYTE_COUNT,
    Stamp, WriteMethod,
};
use ssh_connection::{HostAddress, LoginEvent, ServerCommand, SshConnection, SshFiles, SshOptions};
use tempfile::TempDir;
use tokio::sync::Semaphore;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The server drops new logins at random once 10 are unfinished, and other test files log in too
static LOGIN_ROOM: Semaphore = Semaphore::const_new(4);

/// Runs a script, which is the second value, in the folder that is the first
const RUN_SCRIPT: &str = "cd \"$1\" && s=$2 && shift 2 && eval \"$s\"";

/// More than any command of these tests prints
const MAX_OUTPUT: usize = 8 * 1024 * 1024;

/// Writes the first bytes of a PNG picture to the file `$1`
const MAKE_PNG: &str = "printf '\\211PNG\\r\\n\\032\\n rest' > \"$1\"";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// Where the folder of a case lies
enum Machine {
    ThisComputer,
    Server(SshConnection),
}

/// One folder of a case: `open` inside a temporary folder, so a case can place files outside it
struct Place {
    name: &'static str,
    machine: Machine,
    /// Holds the folder of this computer, or the SSH files of the test
    _temp: TempDir,
    outer: String,
    source: FolderSource,
}

impl Place {
    /// - Runs a shell script in the open folder, on the machine that holds it
    ///
    /// # Arguments
    /// - `script`: the script, which finds its values in `"$1"` and so on
    /// - `value_list`: the values
    ///
    /// # Returns
    /// - what it printed; a script that fails stops the test
    ///
    /// # Example
    /// - Input: `cat a.md`
    /// - Output: the text of the file
    async fn run(&self, script: &str, value_list: &[&str]) -> String {
        let folder = format!("{}/open", self.outer);
        let (is_done, stdout, stderr) = match &self.machine {
            Machine::ThisComputer => {
                let output = Command::new("sh")
                    .args(["-c", RUN_SCRIPT, "sh", &folder, script])
                    .args(value_list)
                    .output()
                    .expect("the shell should start");
                (output.status.success(), output.stdout, output.stderr)
            }
            Machine::Server(connection) => {
                let command = value_list.iter().fold(
                    ServerCommand::new(RUN_SCRIPT)
                        .argument(&folder)
                        .argument(script),
                    |command, value| command.argument(value),
                );
                let output = connection
                    .run_command(&command, MAX_OUTPUT)
                    .await
                    .expect("the command should run");
                (output.exit_code == Some(0), output.stdout, output.stderr)
            }
        };
        assert!(
            is_done,
            "{}: {script:?} should succeed: {}",
            self.name,
            String::from_utf8_lossy(&stderr)
        );
        String::from_utf8_lossy(&stdout).into_owned()
    }

    /// - Lists the names in the open folder, hidden ones included
    ///
    /// # Returns
    /// - the names, one per line
    ///
    /// # Example
    /// - Input: a folder with `a.md`
    /// - Output: `a.md\n`
    async fn names(&self) -> String {
        self.run("ls -A", &[]).await
    }

    /// - Gives the present stamp of a file that must be there
    ///
    /// # Arguments
    /// - `path`: the file
    ///
    /// # Returns
    /// - the stamp
    ///
    /// # Example
    /// - Input: `a.md`
    /// - Output: its stamp
    async fn stamp(&self, path: &str) -> Stamp {
        self.source
            .stamp(&entry(path))
            .await
            .expect("the file should be checked")
            .expect("the file should be there")
    }

    /// - Saves by the two steps of a replacement
    ///
    /// # Arguments
    /// - `path`: the file
    /// - `content`: the new content
    /// - `expected`: the stamp the file must have
    ///
    /// # Returns
    /// - the new stamp
    ///
    /// # Errors
    /// - the error of either step
    ///
    /// # Example
    /// - Input: `a.md`, `new`, and its present stamp
    /// - Output: the file holds `new`
    async fn replace(
        &self,
        path: &str,
        content: &[u8],
        expected: Option<Stamp>,
    ) -> Result<Stamp, Error> {
        let pending = self
            .source
            .write_beside(&entry(path), Arc::new(content.to_vec()))
            .await?;
        self.source.swap_in(pending, expected).await
    }

    /// - Deletes the files of the case, and ends its login
    ///
    /// # Example
    /// - Input: a case that is done
    /// - Output: nothing of it is left on either machine
    async fn close(self) {
        self.run(
            "chmod -R u+rwx . && cd / && rm -rf -- \"$1\"",
            &[&self.outer],
        )
        .await;
        if let Machine::Server(connection) = &self.machine {
            connection.close().await;
        }
    }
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

/// - Logs in to the test server with files made for this one test
/// - A small script answers the SSH program in place of Folio, with the password of the test account
///
/// # Arguments
/// - `temp`: the folder for the SSH files
/// - `port`: the port of the test server
/// - `password`: the password of the test account
///
/// # Returns
/// - the open connection
///
/// # Example
/// - Input: the config keys of the test server
/// - Output: a connection in the state `Connected`
async fn log_in(temp: &TempDir, port: &str, password: &str) -> SshConnection {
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
    fs::write(
        path("config"),
        format!(
            "Host web\n  HostName 127.0.0.1\n  Port {port}\n  User folio\n  IdentityFile none\n  \
             IdentityAgent none\n"
        ),
    )
    .expect("the settings should be written");
    let connection = SshConnection::new(
        HostAddress::parse("web").expect("the host should be accepted"),
        SshOptions {
            helper_program,
            files: SshFiles::for_test(&path("known_hosts"), &path("config"))
                .expect("a temporary path should be plain"),
        },
    );
    let _place = LOGIN_ROOM
        .acquire()
        .await
        .expect("the room should stay open");
    let mut login = connection.log_in().await.expect("the login should start");
    while !matches!(
        login.next_event().await.expect("the login should go on"),
        LoginEvent::Connected
    ) {}
    connection
}

/// - Opens an empty folder on this computer, and one on the test server when it is configured
///
/// # Arguments
/// - `test`: the name of the test, for the skip line
///
/// # Returns
/// - one or two places
///
/// # Example
/// - Input: a machine with an empty `.env`
/// - Output: the local place, and the line `test_skipped`
async fn open_places(test: &str) -> Vec<Place> {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let outer = temp.path().display().to_string();
    let folder = temp.path().join("open");
    fs::create_dir(&folder).expect("the folder should be made");
    let mut place_list = vec![Place {
        name: "local",
        machine: Machine::ThisComputer,
        source: FolderSource::open_local(&folder)
            .await
            .expect("the folder should open"),
        _temp: temp,
        outer,
    }];
    let key_list = ["FOLIO_TEST_SSH_PORT", "FOLIO_TEST_SSH_PASSWORD"].map(sysconf::conf);
    if let [Ok(port), Ok(password)] = key_list {
        let temp = tempfile::tempdir().expect("a temporary folder should be made");
        let connection = log_in(&temp, port, password).await;
        let command = ServerCommand::new("d=$(mktemp -d) && mkdir \"$d/open\" && printf %s \"$d\"");
        let output = connection
            .run_command(&command, MAX_OUTPUT)
            .await
            .expect("the command should run");
        let outer = String::from_utf8(output.stdout).expect("the path should be text");
        place_list.push(Place {
            name: "remote",
            source: FolderSource::open_remote(&connection, &format!("{outer}/open"))
                .await
                .expect("the folder should open"),
            machine: Machine::Server(connection),
            _temp: temp,
            outer,
        });
    } else {
        tracing::warn!(test, reason = "no_test_server", "test_skipped");
    }
    place_list
}

//////////////////////////////////////////////////////////////////////
// FOLDER SOURCE TESTS
//////////////////////////////////////////////////////////////////////

/// - A folder lists by name, with links marked and their targets told apart
///
/// # Example
/// - Input: a file, a folder, a link to a folder outside, and a link to nowhere
/// - Output: the run logs `folder_listed` with 4 entries
#[tokio::test(flavor = "multi_thread")]
async fn list_marks_links() {
    for place in open_places("list_marks_links").await {
        let name = place.name;
        place
            .run(
                "echo hi > b.md && mkdir docs closed && ln -s .. a_link && ln -s missing dead_link \
                 && echo hi > docs/c.md && chmod 0 closed",
                &[],
            )
            .await;
        let listing = place
            .source
            .list(&EntryPath::default())
            .await
            .expect("the folder should list");
        let inner = place.source.list(&entry("docs")).await;
        let file = place.source.list(&entry("b.md")).await;
        let missing = place.source.list(&entry("missing")).await;
        let closed = place.source.list(&entry("closed")).await;
        let is_root = place.run("id -u", &[]).await == "0\n";
        place.close().await;
        tracing::info!(name, listing = ?listing, closed = ?closed, "folder_listed");
        let fact_list: Vec<(&str, EntryKind, bool)> = listing
            .entry_list
            .iter()
            .map(|item| (item.name.as_str(), item.kind, item.is_link))
            .collect();
        assert_eq!(
            fact_list,
            [
                ("a_link", EntryKind::Folder, true),
                ("b.md", EntryKind::File, false),
                ("closed", EntryKind::Folder, false),
                ("dead_link", EntryKind::Other, true),
                ("docs", EntryKind::Folder, false),
            ],
            "{name}: the entries should be sorted and marked"
        );
        assert!(!listing.is_cut, "{name}: a short list should be whole");
        assert_eq!(listing.skipped_count, 0, "{name}: no name is left out");
        assert_eq!(
            inner
                .expect("the inner folder should list")
                .entry_list
                .len(),
            1,
            "{name}: an inner folder should list its own entries"
        );
        assert!(
            matches!(file, Err(Error::NotAFolder { .. })),
            "{name}: a file should not list: {file:?}"
        );
        assert!(
            matches!(missing, Err(Error::NotFound { .. })),
            "{name}: a missing folder should be named: {missing:?}"
        );
        assert!(
            is_root || matches!(closed, Err(Error::NoPermission { .. })),
            "{name}: a closed folder should be refused: {closed:?}"
        );
    }
}

/// - A folder with exactly the limit lists whole, and one name more gives a cut list
///
/// # Example
/// - Input: `MAX_ENTRY_COUNT` files, then one more
/// - Output: the run logs `long_folder_listed` with the limit
#[tokio::test(flavor = "multi_thread")]
async fn long_list_is_cut() {
    for place in open_places("long_list_is_cut").await {
        let name = place.name;
        place
            .run(
                "seq 1 \"$1\" | xargs touch",
                &[&MAX_ENTRY_COUNT.to_string()],
            )
            .await;
        let whole = place.source.list(&EntryPath::default()).await;
        place.run("touch one_more", &[]).await;
        let cut = place.source.list(&EntryPath::default()).await;
        place.close().await;
        let whole = whole.expect("the folder should list");
        let cut = cut.expect("the folder should list");
        tracing::info!(
            name,
            entry_count = cut.entry_list.len(),
            "long_folder_listed"
        );
        assert_eq!(
            (whole.entry_list.len(), whole.is_cut),
            (MAX_ENTRY_COUNT, false),
            "{name}: a list at the limit should be whole"
        );
        assert_eq!(
            (cut.entry_list.len(), cut.is_cut),
            (MAX_ENTRY_COUNT, true),
            "{name}: a longer list should stop at the limit and say so"
        );
    }
}

/// - A name that looks like a command, an option, or a pattern is only a name in every call
/// - A name that is not UTF-8 is left out and counted, where the disk can hold one
///
/// # Example
/// - Input: files named `$(touch pwned)`, `-rf`, and with a line break
/// - Output: the run logs `hostile_name_used` for each, and nothing ran
#[tokio::test(flavor = "multi_thread")]
async fn hostile_name_is_only_a_name() {
    let name_list = [
        "$(touch pwned)",
        "`touch pwned`",
        "; touch pwned #",
        "-rf",
        "--help",
        "a'b\"c\\d",
        "line\nbreak",
        "end of line\n",
        " space ",
        "*",
        "~",
        "%s\\0141",
        "é…",
        "!!",
    ];
    for place in open_places("hostile_name_is_only_a_name").await {
        let place_name = place.name;
        for name in name_list {
            place
                .run(
                    "mkdir -- \"./$1\" && printf %s \"$1\" > \"./$1/$1\" && ln \"./$1/$1\" \"./$1/twin\"",
                    &[name],
                )
                .await;
        }
        let listing = place
            .source
            .list(&EntryPath::default())
            .await
            .expect("the folder should list");
        let mut sorted_list = name_list.to_vec();
        sorted_list.sort_unstable();
        assert_eq!(
            listing
                .entry_list
                .iter()
                .map(|item| item.name.as_str())
                .collect::<Vec<_>>(),
            sorted_list,
            "{place_name}: each name should come as it is"
        );
        for name in name_list {
            let path = format!("{name}/{name}");
            let file = place
                .source
                .read_file(&entry(&path), 1_000)
                .await
                .expect("the file should read");
            assert_eq!(file.content, name.as_bytes(), "{place_name}: {name:?}");
            let method = place.source.write_method(&entry(&path)).await;
            assert!(
                matches!(method, Ok(WriteMethod::InPlace)),
                "{place_name}: the second link of {name:?} should be seen: {method:?}"
            );
            let stamp = place
                .source
                .write_in_place(&entry(&path), Arc::new(b"direct".to_vec()), file.stamp)
                .await
                .expect("the direct write should work");
            place
                .replace(&path, b"swapped", Some(stamp))
                .await
                .expect("the replacement should work");
            let text = place
                .run(
                    "cat -- \"./$1/$1\" \"./$1/twin\" && ls -A \"./$1\" | wc -l",
                    &[name],
                )
                .await;
            tracing::info!(place_name, name, "hostile_name_used");
            assert!(
                text.starts_with("swappeddirect"),
                "{place_name}: both writes should reach {name:?}: {text:?}"
            );
        }
        let found = place
            .run(
                "find .. -name 'pwned*' -o -name '.folio-*'; ls ~/pwned* 2>/dev/null; :",
                &[],
            )
            .await;
        assert_eq!(found, "", "{place_name}: nothing should run or be left");
        let is_linux = place.run("uname", &[]).await == "Linux\n";
        if is_linux {
            place.run("touch \"$(printf '\\377')\"", &[]).await;
            let listing = place
                .source
                .list(&EntryPath::default())
                .await
                .expect("the folder should list");
            assert_eq!(
                (listing.skipped_count, listing.entry_list.len()),
                (1, name_list.len()),
                "{place_name}: a name that is not UTF-8 should be left out and counted"
            );
        }
        place.close().await;
    }
}

/// - A file reads whole up to the limit, and a pipe is refused without waiting for it
///
/// # Example
/// - Input: a file of 2 bytes with limits of 2 and 1, a folder, and a pipe
/// - Output: the run logs `file_read` with 2 bytes
#[tokio::test(flavor = "multi_thread")]
async fn read_keeps_limit() {
    for place in open_places("read_keeps_limit").await {
        let name = place.name;
        place
            .run(
                "printf hi > a.md && mkfifo pipe && printf no > closed && chmod 0 closed",
                &[],
            )
            .await;
        let file = place
            .source
            .read_file(&entry("a.md"), 2)
            .await
            .expect("the file should read");
        let stamp = place.stamp("a.md").await;
        let over = place.source.read_file(&entry("a.md"), 1).await;
        let pipe = place.source.read_file(&entry("pipe"), 9).await;
        let folder = place.source.read_file(&EntryPath::default(), 9).await;
        let missing = place.source.read_file(&entry("gone.md"), 9).await;
        let below_file = place.source.stamp(&entry("a.md/b")).await;
        let closed = place.source.read_file(&entry("closed"), 9).await;
        let no_stamp = place.source.stamp(&entry("gone.md")).await;
        let is_root = place.run("id -u", &[]).await == "0\n";
        place.close().await;
        tracing::info!(name, stamp = ?file.stamp, "file_read");
        assert_eq!(file.content, b"hi", "{name}: the content should be whole");
        assert_eq!(file.stamp.byte_count, 2, "{name}: the size is in the stamp");
        assert_eq!(
            stamp, file.stamp,
            "{name}: an untouched file should keep its stamp"
        );
        assert!(
            matches!(
                over,
                Err(Error::TooLarge {
                    byte_count: 2,
                    max_byte_count: 1,
                    ..
                })
            ),
            "{name}: a file over the limit should be refused with its size: {over:?}"
        );
        for outcome in [pipe, folder] {
            assert!(
                matches!(outcome, Err(Error::NotAFile { .. })),
                "{name}: a pipe and a folder should be refused: {outcome:?}"
            );
        }
        assert!(
            matches!(missing, Err(Error::NotFound { .. })),
            "{name}: a missing file should be named: {missing:?}"
        );
        assert!(
            is_root || matches!(closed, Err(Error::NoPermission { .. })),
            "{name}: a closed file should be refused: {closed:?}"
        );
        for outcome in [no_stamp, below_file] {
            assert!(
                matches!(outcome, Ok(None)),
                "{name}: a missing file should have no stamp: {outcome:?}"
            );
        }
    }
}

/// - Files of every size around the pieces of a file transfer arrive whole in both directions
///
/// # Example
/// - Input: files of 0 bytes, one piece, two pieces and a byte, and 3 MB
/// - Output: the run logs `large_file_saved` for each
#[tokio::test(flavor = "multi_thread")]
async fn large_file_stays_whole() {
    // no two pieces of this text are the same, so a wrong order shows
    let text: Vec<u8> = (0..450_000)
        .flat_map(|number| format!("{number}\n").into_bytes())
        .collect();
    for place in open_places("large_file_stays_whole").await {
        let name = place.name;
        for byte_count in [0, 32_768, 65_537, 3_000_000] {
            let content = &text[..byte_count];
            let limit = u64::try_from(byte_count).expect("the size should fit");
            place
                .run(
                    "rm -f big; : > big; [ \"$1\" = 0 ] || seq 0 449999 | head -c \"$1\" > big",
                    &[&byte_count.to_string()],
                )
                .await;
            let file = place
                .source
                .read_file(&entry("big"), limit)
                .await
                .expect("the file should read");
            assert!(
                file.content == content,
                "{name}: {byte_count} bytes should read whole, not {}",
                file.content.len()
            );
            let changed: Vec<u8> = content.iter().rev().copied().collect();
            place
                .replace("big", &changed, Some(file.stamp))
                .await
                .expect("the save should work");
            let present = place
                .source
                .read_file(&entry("big"), limit)
                .await
                .expect("the file should read back");
            tracing::info!(name, byte_count, "large_file_saved");
            assert!(
                present.content == changed,
                "{name}: {byte_count} bytes should be saved whole"
            );
        }
        place.close().await;
    }
}

/// - Each kind of picture is told by its content
///
/// # Example
/// - Input: the first bytes of each kind, in files named `a`
/// - Output: the run logs `image_read` for each
#[tokio::test(flavor = "multi_thread")]
async fn image_kind_comes_from_content() {
    let case_list = [
        ("\\211PNG\\r\\n\\032\\n rest", ImageType::Png, "image/png"),
        ("\\377\\330\\377\\340", ImageType::Jpeg, "image/jpeg"),
        ("GIF89a", ImageType::Gif, "image/gif"),
        ("RIFF\\0\\0\\0\\0WEBPVP8 ", ImageType::Webp, "image/webp"),
        ("\\0\\0\\0\\040ftypavif", ImageType::Avif, "image/avif"),
        (
            "<?xml version=\"1.0\"?>\\n<!-- <p> --><!DOCTYPE svg [<!ENTITY a \"b\">]><svg/>",
            ImageType::Svg,
            "image/svg+xml",
        ),
    ];
    for place in open_places("image_kind_comes_from_content").await {
        let name = place.name;
        for (content, image_type, media_type) in case_list {
            place.run("printf \"$1\" > a", &[content]).await;
            let byte_count = place.stamp("a").await.byte_count;
            let image = place
                .source
                .read_image(&entry("a"))
                .await
                .expect("the picture should read");
            tracing::info!(name, image_type = ?image.image_type, "image_read");
            assert_eq!(image.image_type, image_type, "{name}: the kind");
            assert_eq!(
                u64::try_from(image.content.len()),
                Ok(byte_count),
                "{name}: the bytes should be whole"
            );
            assert_eq!(
                image_type.media_type(),
                media_type,
                "{name}: the media type"
            );
        }
        place.close().await;
    }
}

/// - An image path cannot read a private file, neither by a link nor by a picture's file name
///
/// # Example
/// - Input: links that lead out of the folder, a text named `key.png`, and a huge file
/// - Output: the run logs `image_refused` for each
#[tokio::test(flavor = "multi_thread")]
async fn image_outside_or_fake_is_refused() {
    for place in open_places("image_outside_or_fake_is_refused").await {
        let name = place.name;
        // The name of this neighbor starts like the open folder, which a check by text would miss
        place.run("mkdir ../open_private", &[]).await;
        for path in ["../open_private/a.png", "real.png", "../a.png"] {
            place.run(MAKE_PNG, &[path]).await;
        }
        place
            .run(
                "ln -s \"$PWD/../open_private/a.png\" file_link.png && \
                 ln -s ../open_private folder_link && ln -s .. up && \
                 ln -s file_link.png second_link.png && \
                 printf 'PRIVATE KEY' > key.png && printf '<p><svg/></p>' > page.svg && \
                 ln -s real.png inner_link.png && \
                 dd if=/dev/null of=huge.png bs=1 seek=\"$1\" 2>/dev/null",
                &[&(MAX_IMAGE_BYTE_COUNT + 1).to_string()],
            )
            .await;
        for path in [
            "file_link.png",
            "folder_link/a.png",
            "up/a.png",
            "second_link.png",
        ] {
            let outcome = place.source.read_image(&entry(path)).await;
            tracing::info!(name, path, outcome = ?outcome, "image_refused");
            assert!(
                matches!(outcome, Err(Error::OutsideFolder { .. })),
                "{name}: {path} should be refused as outside: {outcome:?}"
            );
        }
        for path in ["key.png", "page.svg"] {
            let outcome = place.source.read_image(&entry(path)).await;
            assert!(
                matches!(outcome, Err(Error::NotAnImage { .. })),
                "{name}: {path} should be refused as no image: {outcome:?}"
            );
        }
        let huge = place.source.read_image(&entry("huge.png")).await;
        assert!(
            matches!(huge, Err(Error::TooLarge { .. })),
            "{name}: a huge image should be refused: {huge:?}"
        );
        let inner = place.source.read_image(&entry("inner_link.png")).await;
        assert!(
            inner.is_ok(),
            "{name}: a link that stays inside should read: {inner:?}"
        );
        let text = place
            .source
            .read_file(&entry("folder_link/a.png"), 100)
            .await;
        assert!(
            text.is_ok(),
            "{name}: a link that the operator clicks may lead outside: {text:?}"
        );
        place.close().await;
    }
}

/// - A replacement keeps the mode and attributes, gives the right stamp, and leaves no other file
///
/// # Example
/// - Input: `a.md` with mode `640` and an attribute, saved twice
/// - Output: the run logs `file_replaced`
#[tokio::test(flavor = "multi_thread")]
async fn replace_keeps_what_the_file_had() {
    for place in open_places("replace_keeps_what_the_file_had").await {
        let name = place.name;
        place
            .run("printf 'old text' > a.md && chmod 640 a.md", &[])
            .await;
        match &place.machine {
            Machine::ThisComputer => {
                let file_path = format!("{}/open/a.md", place.outer);
                xattr::set(file_path, "user.folio_test", b"red")
                    .expect("the attribute should be set");
            }
            Machine::Server(_) => {
                place
                    .run("setfattr -n user.folio_test -v red a.md", &[])
                    .await;
            }
        }
        let stamp = place.stamp("a.md").await;
        let method = place
            .source
            .write_method(&entry("a.md"))
            .await
            .expect("the file may be saved");
        assert_eq!(
            method,
            WriteMethod::Replace,
            "{name}: a plain file is replaced"
        );
        let pending = place
            .source
            .write_beside(&entry("a.md"), Arc::new(b"new".to_vec()))
            .await
            .expect("the new file should be written");
        assert_eq!(
            place
                .run("cat a.md && ls -l .folio-* | cut -c 5-10", &[])
                .await
                .split_at(8)
                .0,
            "old text",
            "{name}: the target should stay as it is until the swap"
        );
        let new_stamp = place
            .source
            .swap_in(pending, Some(stamp))
            .await
            .expect("the swap should work");
        tracing::info!(name, stamp = ?new_stamp, "file_replaced");
        assert_eq!(
            place.stamp("a.md").await,
            new_stamp,
            "{name}: the stamp should be the file's"
        );
        place
            .replace("a.md", b"newer", Some(new_stamp))
            .await
            .expect("the next save should accept the stamp");
        let facts = place.run("cat a.md; ls -l a.md | cut -c 1-10", &[]).await;
        assert_eq!(
            facts, "newer-rw-r-----\n",
            "{name}: the new text should have the old mode"
        );
        let attribute = match &place.machine {
            Machine::ThisComputer => {
                let file_path = format!("{}/open/a.md", place.outer);
                let value = xattr::get(file_path, "user.folio_test")
                    .expect("the attribute should read")
                    .unwrap_or_default();
                String::from_utf8_lossy(&value).into_owned()
            }
            Machine::Server(_) => {
                place
                    .run("getfattr --only-values -n user.folio_test a.md", &[])
                    .await
            }
        };
        assert_eq!(attribute, "red", "{name}: the attribute should be kept");
        assert_eq!(
            place.names().await,
            "a.md\n",
            "{name}: no other file should be left"
        );
        place.close().await;
    }
}

/// - A new file gets the mode that any other program would give it
///
/// # Example
/// - Input: a save of the missing file `new.md`, and `touch other.md`
/// - Output: both files have the same mode
#[tokio::test(flavor = "multi_thread")]
async fn new_file_has_usual_mode() {
    for place in open_places("new_file_has_usual_mode").await {
        let name = place.name;
        let method = place.source.write_method(&entry("new.md")).await;
        let saved = place.replace("new.md", b"hi", None).await;
        let no_folder = place.replace("missing/new.md", b"hi", None).await;
        let facts = place
            .run("touch other.md; ls -l new.md other.md | cut -c 1-10", &[])
            .await;
        place.close().await;
        tracing::info!(name, facts, "new_file_saved");
        assert!(
            matches!(method, Ok(WriteMethod::Replace)),
            "{name}: a missing file needs no direct write: {method:?}"
        );
        assert!(saved.is_ok(), "{name}: the file should be made: {saved:?}");
        let mode_list: Vec<&str> = facts.lines().collect();
        assert_eq!(mode_list[0], mode_list[1], "{name}: the usual mode");
        assert!(
            matches!(no_folder, Err(Error::NotFound { .. })),
            "{name}: a missing folder should be named: {no_folder:?}"
        );
    }
}

/// - A file changed, deleted, or created outside is never overwritten without its present stamp
///
/// # Example
/// - Input: an outside write, a deletion, and a new file in the place of a deleted one
/// - Output: the run logs `conflict_found`
#[tokio::test(flavor = "multi_thread")]
async fn outside_change_stops_a_save() {
    for place in open_places("outside_change_stops_a_save").await {
        let name = place.name;
        place.run("printf 'old text' > a.md", &[]).await;
        let stamp = place.stamp("a.md").await;
        // the same size, so only the time and the file number can tell
        place.run("sleep 0.02; printf 'OUTSIDE!' > a.md", &[]).await;
        let swapped = place.replace("a.md", b"mine", Some(stamp)).await;
        tracing::info!(name, outcome = ?swapped, "conflict_found");
        let written = place
            .source
            .write_in_place(&entry("a.md"), Arc::new(b"mine".to_vec()), stamp)
            .await;
        let unexpected = place.replace("a.md", b"mine", None).await;
        for outcome in [swapped, written, unexpected] {
            assert!(
                matches!(outcome, Err(Error::Changed { .. })),
                "{name}: a stale stamp should stop every write: {outcome:?}"
            );
        }
        assert_eq!(
            place.run("cat a.md; ls -A", &[]).await,
            "OUTSIDE!a.md\n",
            "{name}: the outside text should be untouched, with no other file"
        );
        place.run("rm a.md", &[]).await;
        for outcome in [
            place.replace("a.md", b"mine", Some(stamp)).await,
            place
                .source
                .write_in_place(&entry("a.md"), Arc::new(b"mine".to_vec()), stamp)
                .await,
        ] {
            assert!(
                matches!(outcome, Err(Error::Changed { .. })),
                "{name}: a deleted file should stop every write: {outcome:?}"
            );
        }
        place
            .replace("a.md", b"mine", None)
            .await
            .expect("a deleted file should come back when asked for");
        assert_eq!(
            place.run("cat a.md; ls -A", &[]).await,
            "minea.md\n",
            "{name}: the text should be back, with no other file"
        );
        place.close().await;
    }
}

/// - A replacement that is given up deletes its waiting file
///
/// # Example
/// - Input: a waiting file that is dropped
/// - Output: only `a.md` is left
#[tokio::test(flavor = "multi_thread")]
async fn dropped_write_leaves_no_file() {
    for place in open_places("dropped_write_leaves_no_file").await {
        let name = place.name;
        place.run("printf 'old text' > a.md", &[]).await;
        let pending = place
            .source
            .write_beside(&entry("a.md"), Arc::new(b"new".to_vec()))
            .await
            .expect("the new file should be written");
        let while_waiting = place.names().await;
        drop(pending);
        // a server needs a moment, since a drop does not wait for it
        let mut names = place.names().await;
        for _ in 0..20 {
            if names != "a.md\n" {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                names = place.names().await;
            }
        }
        place.close().await;
        tracing::info!(name, while_waiting, "write_dropped");
        assert!(
            while_waiting.contains(".folio-"),
            "{name}: the new file should wait beside the target"
        );
        assert_eq!(names, "a.md\n", "{name}: the waiting file should be gone");
    }
}

/// - A file with two names is written in place, and both names show the new text
///
/// # Example
/// - Input: `a.md` with a second hard link `b.md`
/// - Output: the run logs `written_in_place`
#[tokio::test(flavor = "multi_thread")]
async fn hard_link_is_written_in_place() {
    for place in open_places("hard_link_is_written_in_place").await {
        let name = place.name;
        place
            .run("printf 'old text' > a.md && ln a.md b.md", &[])
            .await;
        let stamp = place.stamp("a.md").await;
        let method = place.source.write_method(&entry("a.md")).await;
        let mut new_stamp = stamp;
        for text in ["a text that is longer than the old one", "new", ""] {
            new_stamp = place
                .source
                .write_in_place(&entry("a.md"), Arc::new(text.into()), new_stamp)
                .await
                .expect("the write should work");
            tracing::info!(name, stamp = ?new_stamp, "written_in_place");
            assert_eq!(
                place.run("cat b.md", &[]).await,
                text,
                "{name}: the second name should show the new text, cut to its length"
            );
            assert_eq!(
                place.stamp("a.md").await,
                new_stamp,
                "{name}: the stamp should be the file's"
            );
        }
        place.close().await;
        assert!(
            matches!(method, Ok(WriteMethod::InPlace)),
            "{name}: a second name forbids a new file: {method:?}"
        );
        assert_eq!(
            new_stamp.file_number, stamp.file_number,
            "{name}: the file should be the same one"
        );
    }
}

/// - A save through a link changes the file it leads to, and the link stays
/// - A link that leads nowhere is not replaced
///
/// # Example
/// - Input: `link.md` to `a.md`, and `dead.md` to a missing file
/// - Output: the run logs `saved_through_link`
#[tokio::test(flavor = "multi_thread")]
async fn link_stays_a_link() {
    for place in open_places("link_stays_a_link").await {
        let name = place.name;
        place
            .run(
                "mkdir ../else && printf 'old text' > ../else/a.md && ln -s ../else/a.md link.md && \
                 ln -s missing dead.md",
                &[],
            )
            .await;
        let stamp = place.stamp("link.md").await;
        let saved = place.replace("link.md", b"new", Some(stamp)).await;
        let dead = place.replace("dead.md", b"new", None).await;
        let facts = place
            .run(
                "cat ../else/a.md; ls -A ../else; readlink link.md dead.md; ls -A",
                &[],
            )
            .await;
        place.close().await;
        tracing::info!(name, facts, "saved_through_link");
        assert!(
            saved.is_ok(),
            "{name}: the save should follow the link: {saved:?}"
        );
        assert!(
            matches!(dead, Err(Error::NotFound { .. })),
            "{name}: a link that leads nowhere should be refused: {dead:?}"
        );
        assert_eq!(
            facts, "newa.md\n../else/a.md\nmissing\ndead.md\nlink.md\n",
            "{name}: the target should hold the text, and both links should stay"
        );
    }
}

/// - A read-only file is refused, and a folder that takes no new file asks for a write in place
/// - The root account may write everywhere, so the local case is left out there
///
/// # Example
/// - Input: `a.md` with mode `444`, then with mode `644` in a folder with mode `555`
/// - Output: the run logs `permissions_checked`
#[tokio::test(flavor = "multi_thread")]
async fn permissions_decide_the_method() {
    for place in open_places("permissions_decide_the_method").await {
        let name = place.name;
        if place.run("id -u", &[]).await == "0\n" {
            tracing::warn!(
                test = "permissions_decide_the_method",
                reason = "root_account",
                "test_skipped"
            );
            place.close().await;
            continue;
        }
        place
            .run("printf 'old text' > a.md && chmod 444 a.md", &[])
            .await;
        let stamp = place.stamp("a.md").await;
        let read_only_method = place.source.write_method(&entry("a.md")).await;
        let read_only_save = place.replace("a.md", b"new", Some(stamp)).await;
        place.run("chmod 644 a.md && chmod 555 .", &[]).await;
        let closed_folder_method = place.source.write_method(&entry("a.md")).await;
        let closed_folder_save = place
            .source
            .write_in_place(&entry("a.md"), Arc::new(b"new".to_vec()), stamp)
            .await;
        let new_file = place.replace("b.md", b"new", None).await;
        let facts = place.run("cat a.md; ls -A", &[]).await;
        place.close().await;
        tracing::info!(name, read_only = ?read_only_method, new_file = ?new_file, "permissions_checked");
        assert!(
            matches!(read_only_method, Err(Error::NoPermission { .. })),
            "{name}: a read-only file should be refused: {read_only_method:?}"
        );
        assert!(
            matches!(read_only_save, Err(Error::NoPermission { .. })),
            "{name}: a read-only file should not be replaced: {read_only_save:?}"
        );
        assert!(
            matches!(closed_folder_method, Ok(WriteMethod::InPlace)),
            "{name}: a closed folder should ask for a write in place: {closed_folder_method:?}"
        );
        assert!(
            closed_folder_save.is_ok(),
            "{name}: the write in place should work there: {closed_folder_save:?}"
        );
        assert!(
            matches!(new_file, Err(Error::NoPermission { .. })),
            "{name}: a closed folder should take no new file: {new_file:?}"
        );
        assert_eq!(facts, "newa.md\n", "{name}: only the direct write counts");
    }
}

/// - A file with extended permissions is written in place
///
/// # Example
/// - Input: `a.md` after `chmod +a` on macOS, or `setfacl` on Linux
/// - Output: the run logs `extended_permissions_found`
#[tokio::test(flavor = "multi_thread")]
async fn extended_permissions_ask_for_in_place() {
    for place in open_places("extended_permissions_ask_for_in_place").await {
        let name = place.name;
        let answer = place
            .run(
                "printf 'old text' > a.md; case $(uname) in \
                 Darwin) chmod +a 'everyone allow read' a.md ;; \
                 *) command -v setfacl >/dev/null || { echo no_setfacl; exit; }; \
                 setfacl -m u:1:r a.md ;; esac",
                &[],
            )
            .await;
        let method = place.source.write_method(&entry("a.md")).await;
        place.close().await;
        if answer.is_empty() {
            tracing::info!(name, method = ?method, "extended_permissions_found");
            assert!(
                matches!(method, Ok(WriteMethod::InPlace)),
                "{name}: a new file would lose them: {method:?}"
            );
        } else {
            tracing::warn!(
                test = "extended_permissions_ask_for_in_place",
                reason = "no_setfacl",
                "test_skipped"
            );
        }
    }
}
