//! smoke_file_actions.rs — the file actions and the file stream, on a folder of this computer and on one of a server
//! - Files are prepared and checked by shell commands on the machine that holds the folder
//! - Deleted items of this computer go into a folder of the test, never into the operator's trash
//! - Without the config keys of the test server, each case runs on this computer alone

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
};

use folder_source::{EntryKind, EntryPath, Error, FolderSource, Removal, STREAM_CHUNK_BYTE_COUNT};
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
    /// Takes the deleted items of this computer; a server has none
    trash: Option<PathBuf>,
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

    /// - Tells whether anything, a link included, is at a name of the open folder
    ///
    /// # Arguments
    /// - `name`: the path from the open folder
    ///
    /// # Returns
    /// - whether the name is taken
    ///
    /// # Example
    /// - Input: `a.md` that exists
    /// - Output: `true`
    async fn has(&self, name: &str) -> bool {
        self.run(
            "if [ -e \"$1\" ] || [ -L \"$1\" ]; then printf yes; fi",
            &[name],
        )
        .await
            == "yes"
    }

    /// - Counts the entries of a folder, hidden ones included, and a name with a line break once
    ///
    /// # Arguments
    /// - `folder`: the folder, from the open folder
    ///
    /// # Returns
    /// - the count of entries
    ///
    /// # Example
    /// - Input: `.` holding `a.md` and `b.md`
    /// - Output: `2`
    async fn entry_count(&self, folder: &str) -> usize {
        self.run(
            "find \"$1\" -mindepth 1 -maxdepth 1 -print0 | tr -cd '\\000' | wc -c",
            &[folder],
        )
        .await
        .trim()
        .parse()
        .expect("the count should be a number")
    }

    /// - Lists what the folder for deleted items holds, as `folder/name` pairs
    ///
    /// # Returns
    /// - the items, or none for a server
    ///
    /// # Example
    /// - Input: a deleted `a.md`
    /// - Output: `["folio-trash-x7Kd02/a.md"]`
    fn trashed(&self) -> Vec<String> {
        let mut item_list = Vec::new();
        for folder in fs::read_dir(self.trash.as_deref().unwrap_or(Path::new("/nonexistent")))
            .into_iter()
            .flatten()
        {
            let folder = folder.expect("the trash folder should be listed").path();
            for item in fs::read_dir(&folder).expect("an item folder should be listed") {
                let name = item.expect("an item should be listed").file_name();
                item_list.push(format!(
                    "{}/{}",
                    folder.file_name().unwrap_or_default().to_string_lossy(),
                    name.to_string_lossy()
                ));
            }
        }
        item_list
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
    let trash = temp.path().join("trash");
    fs::create_dir(&folder).expect("the folder should be made");
    let mut place_list = vec![Place {
        name: "local",
        machine: Machine::ThisComputer,
        source: FolderSource::open_local(&folder)
            .await
            .expect("the folder should open")
            .with_trash_folder(&trash),
        _temp: temp,
        outer,
        trash: Some(trash),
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
            trash: None,
        });
    } else {
        tracing::warn!(test, reason = "no_test_server", "test_skipped");
    }
    place_list
}

//////////////////////////////////////////////////////////////////////
// FILE ACTION TESTS
//////////////////////////////////////////////////////////////////////

/// - New files and folders are made empty, and a taken name is never touched
///
/// # Example
/// - Input: a new file, a new folder, and a name that is a file, a folder, a link, or a dead link
/// - Output: the run logs `entries_created`, and each taken name gives `Error::AlreadyExists`
#[tokio::test(flavor = "multi_thread")]
async fn create_makes_new_entries() {
    for place in open_places("create_makes_new_entries").await {
        let source = &place.source;
        source
            .create_file(&entry("notes.md"))
            .await
            .expect("the file should be made");
        source
            .create_folder(&entry("drafts"))
            .await
            .expect("the folder should be made");
        source
            .create_file(&entry("drafts/a.md"))
            .await
            .expect("a file in the new folder should be made");
        place
            .run("ln -s nowhere dead; ln -s drafts live", &[])
            .await;
        let size = place.run("wc -c < notes.md", &[]).await;
        assert_eq!(
            size.trim(),
            "0",
            "{}: the new file should be empty",
            place.name
        );
        assert_eq!(
            place.entry_count("drafts").await,
            1,
            "{}: the new folder should hold the new file",
            place.name
        );
        for taken in ["notes.md", "drafts", "dead", "live"] {
            let file_error = source.create_file(&entry(taken)).await;
            let folder_error = source.create_folder(&entry(taken)).await;
            assert!(
                matches!(file_error, Err(Error::AlreadyExists { .. })),
                "{}: a file may not take the name {taken}: {file_error:?}",
                place.name
            );
            assert!(
                matches!(folder_error, Err(Error::AlreadyExists { .. })),
                "{}: a folder may not take the name {taken}: {folder_error:?}",
                place.name
            );
        }
        let missing = source.create_file(&entry("nowhere/a.md")).await;
        assert!(
            matches!(missing, Err(Error::NotFound { .. })),
            "{}: a folder that is missing should be NotFound: {missing:?}",
            place.name
        );
        let under_file = source.create_folder(&entry("notes.md/sub")).await;
        assert!(
            matches!(under_file, Err(Error::NotAFolder { .. })),
            "{}: a file is no folder to make things in: {under_file:?}",
            place.name
        );
        let top = source.create_file(&EntryPath::default()).await;
        assert!(
            matches!(top, Err(Error::BadPath { .. })),
            "{}: the open folder itself is no new entry: {top:?}",
            place.name
        );
        assert!(
            !place.has("nowhere").await,
            "{}: a dead link should not be written through",
            place.name
        );
        let local_path = source.local_path(&entry("drafts/a.md"));
        assert_eq!(
            local_path.is_some(),
            place.trash.is_some(),
            "{}: only a folder of this computer has a path on it",
            place.name
        );
        tracing::info!(place = place.name, "entries_created");
        place.close().await;
    }
}

/// - A rename never replaces, refuses names that are no names, and moves a link as the link
///
/// # Example
/// - Input: `a.md` renamed to a taken name, to a bad name, and to a free name
/// - Output: the run logs `renamed`, and nothing is lost on the way
#[tokio::test(flavor = "multi_thread")]
async fn rename_never_replaces() {
    for place in open_places("rename_never_replaces").await {
        let source = &place.source;
        place
            .run(
                "printf one > a.md; printf two > b.md; mkdir docs; printf in > docs/f; \
                 ln -s docs link; ln -s nowhere dead; mkdir ../target; printf s > ../target/secret; \
                 ln -s ../target out",
                &[],
            )
            .await;
        for taken in ["b.md", "docs", "link", "dead"] {
            let outcome = source.rename(&entry("a.md"), taken).await;
            assert!(
                matches!(&outcome, Err(Error::AlreadyExists { path }) if path == taken),
                "{}: renaming onto {taken} should name that path: {outcome:?}",
                place.name
            );
        }
        assert_eq!(
            place.run("cat a.md b.md docs/f", &[]).await,
            "onetwoin",
            "{}: a refused rename should lose nothing",
            place.name
        );
        for bad in ["", ".", "..", "x/y", "../x", "a\0b"] {
            let outcome = source.rename(&entry("a.md"), bad).await;
            assert!(
                matches!(outcome, Err(Error::BadPath { .. })),
                "{}: {bad:?} is no name: {outcome:?}",
                place.name
            );
        }
        let top = source.rename(&EntryPath::default(), "x").await;
        assert!(
            matches!(top, Err(Error::BadPath { .. })),
            "{}: the open folder cannot be renamed: {top:?}",
            place.name
        );
        let missing = source.rename(&entry("gone.md"), "x.md").await;
        assert!(
            matches!(missing, Err(Error::NotFound { .. })),
            "{}: a missing entry should be NotFound: {missing:?}",
            place.name
        );
        let renamed = source
            .rename(&entry("a.md"), "c.md")
            .await
            .expect("a free name should be taken");
        assert_eq!(renamed, entry("c.md"), "{}: the new path", place.name);
        assert_eq!(
            source
                .rename(&entry("c.md"), "c.md")
                .await
                .expect("the same name should be no error"),
            entry("c.md"),
            "{}: the same name changes nothing",
            place.name
        );
        let in_folder = source
            .rename(&entry("docs/f"), "g")
            .await
            .expect("a rename in a folder should work");
        assert_eq!(
            in_folder,
            entry("docs/g"),
            "{}: the path keeps its folder",
            place.name
        );
        source
            .rename(&entry("link"), "link2")
            .await
            .expect("a link should be renamed");
        source
            .rename(&entry("out"), "out2")
            .await
            .expect("a link out of the folder should be renamed");
        source
            .rename(&entry("docs"), "papers")
            .await
            .expect("a folder should be renamed");
        assert_eq!(
            place
                .run("cat c.md papers/g ../target/secret; test -L link2 && test -L out2 && echo links", &[])
                .await,
            "onein" .to_owned() + "slinks\n",
            "{}: content and links should survive a rename",
            place.name
        );
        assert!(
            !place.has("a.md").await && !place.has("docs").await && !place.has("link").await,
            "{}: the old names should be gone",
            place.name
        );
        source
            .rename(&entry("c.md"), "C.md")
            .await
            .expect("a change of case should be allowed");
        assert_eq!(
            place.run("ls | grep -c '^C.md$'", &[]).await.trim(),
            "1",
            "{}: the name should show the new case",
            place.name
        );
        tracing::info!(place = place.name, "renamed");
        place.close().await;
    }
}

/// - A move puts an entry into another folder, never into itself, and never over a file
///
/// # Example
/// - Input: `a.md` moved into `docs`, which holds an `a.md` already, and then into `other`
/// - Output: the run logs `moved`, and the first move changes nothing
#[tokio::test(flavor = "multi_thread")]
async fn move_goes_into_a_folder() {
    for place in open_places("move_goes_into_a_folder").await {
        let source = &place.source;
        place
            .run(
                "mkdir -p docs/sub other; printf x > a.md; printf y > docs/a.md; \
                 printf z > docs/b.md; ln -s nowhere dead; printf f > file",
                &[],
            )
            .await;
        let taken = source.move_to(&entry("a.md"), &entry("docs")).await;
        assert!(
            matches!(&taken, Err(Error::AlreadyExists { path }) if path == "docs/a.md"),
            "{}: a name that is taken in the folder should name the new path: {taken:?}",
            place.name
        );
        assert_eq!(
            place.run("cat a.md docs/a.md", &[]).await,
            "xy",
            "{}: a refused move should lose nothing",
            place.name
        );
        let to_top = source
            .move_to(&entry("docs/b.md"), &EntryPath::default())
            .await
            .expect("a move to the open folder should work");
        assert_eq!(
            to_top,
            entry("b.md"),
            "{}: the path after the move",
            place.name
        );
        let into_other = source
            .move_to(&entry("a.md"), &entry("other"))
            .await
            .expect("a move into a free folder should work");
        assert_eq!(
            into_other,
            entry("other/a.md"),
            "{}: the path after the move",
            place.name
        );
        for folder in ["docs", "docs/sub"] {
            let outcome = source.move_to(&entry("docs"), &entry(folder)).await;
            assert!(
                matches!(outcome, Err(Error::IntoItself { .. })),
                "{}: docs may not go into {folder}: {outcome:?}",
                place.name
            );
        }
        let same = source
            .move_to(&entry("other/a.md"), &entry("other"))
            .await
            .expect("a move to the same folder should be no error");
        assert_eq!(same, entry("other/a.md"), "{}: nothing moved", place.name);
        let moved_folder = source
            .move_to(&entry("docs"), &entry("other"))
            .await
            .expect("a folder should move with what it holds");
        assert_eq!(
            moved_folder,
            entry("other/docs"),
            "{}: the path of the folder",
            place.name
        );
        source
            .move_to(&entry("dead"), &entry("other"))
            .await
            .expect("a link that leads nowhere should move");
        let under_file = source.move_to(&entry("b.md"), &entry("file")).await;
        assert!(
            matches!(under_file, Err(Error::NotAFolder { .. })),
            "{}: a file is no folder to move into: {under_file:?}",
            place.name
        );
        let missing = source.move_to(&entry("b.md"), &entry("nowhere")).await;
        assert!(
            matches!(missing, Err(Error::NotFound { .. })),
            "{}: a missing folder should be NotFound: {missing:?}",
            place.name
        );
        let top = source.move_to(&EntryPath::default(), &entry("other")).await;
        assert!(
            matches!(top, Err(Error::BadPath { .. })),
            "{}: the open folder cannot be moved: {top:?}",
            place.name
        );
        assert_eq!(
            place
                .run(
                    "cat other/docs/a.md other/a.md b.md; test -L other/dead && echo link",
                    &[]
                )
                .await,
            "yxzlink\n",
            "{}: content should survive the moves",
            place.name
        );
        tracing::info!(place = place.name, "moved");
        place.close().await;
    }
}

/// - A delete goes to the trash on this computer and is final on a server, and a link goes alone
///
/// # Example
/// - Input: a file, a folder with items, and links to a file and a folder outside
/// - Output: the run logs `deleted`, and everything outside the folder is as it was
#[tokio::test(flavor = "multi_thread")]
async fn delete_keeps_what_a_link_leads_to() {
    for place in open_places("delete_keeps_what_a_link_leads_to").await {
        let source = &place.source;
        place
            .run(
                "printf data > a.md; mkdir -p tree/x/y; printf 1 > tree/x/y/f; printf 2 > tree/g; \
                 mkdir ../target; printf s > ../target/secret; ln -s ../target tlink; \
                 ln -s ../target/secret flink; ln -s nowhere dead",
                &[],
            )
            .await;
        let file = source
            .measure(&entry("a.md"))
            .await
            .expect("a file should be measured");
        assert_eq!(
            (file.kind, file.is_link, file.item_count),
            (EntryKind::File, false, 0),
            "{}: a file has nothing below it",
            place.name
        );
        let folder = source
            .measure(&entry("tree"))
            .await
            .expect("a folder should be measured");
        assert_eq!(
            (folder.kind, folder.item_count, folder.is_cut),
            (EntryKind::Folder, 4, false),
            "{}: tree holds x, x/y, x/y/f, and g",
            place.name
        );
        let link = source
            .measure(&entry("tlink"))
            .await
            .expect("a link should be measured");
        assert_eq!(
            (link.kind, link.is_link, link.item_count),
            (EntryKind::Folder, true, 0),
            "{}: a link counts for nothing below it",
            place.name
        );
        let dead = source
            .measure(&entry("dead"))
            .await
            .expect("a dead link should be measured");
        assert_eq!(
            (dead.kind, dead.is_link),
            (EntryKind::Other, true),
            "{}: a link to nowhere is a link",
            place.name
        );
        let expected = if place.trash.is_some() {
            Removal::Trashed
        } else {
            Removal::Erased
        };
        for name in ["a.md", "tree", "tlink", "flink", "dead"] {
            let removal = source
                .delete(&entry(name))
                .await
                .expect("an entry should be deleted");
            assert_eq!(removal, expected, "{}: where {name} went", place.name);
            assert!(
                !place.has(name).await,
                "{}: {name} should be gone",
                place.name
            );
        }
        assert_eq!(
            place.run("cat ../target/secret; ls ../target", &[]).await,
            "ssecret\n",
            "{}: what a link led to should stay",
            place.name
        );
        if place.trash.is_some() {
            let mut item_list = place.trashed();
            item_list.sort_by_key(|item| item.split('/').nth(1).map(str::to_owned));
            let name_list: Vec<&str> = item_list
                .iter()
                .filter_map(|item| item.split('/').nth(1))
                .collect();
            assert_eq!(
                name_list,
                ["a.md", "dead", "flink", "tlink", "tree"],
                "{}: each deleted entry should wait in the trash",
                place.name
            );
        }
        for bad in [
            source.delete(&EntryPath::default()).await,
            source.delete(&entry("gone")).await,
        ] {
            assert!(
                matches!(bad, Err(Error::BadPath { .. } | Error::NotFound { .. })),
                "{}: the open folder and a missing entry cannot be deleted: {bad:?}",
                place.name
            );
        }
        place
            .run("mkdir ro && printf x > ro/f && chmod 555 ro", &[])
            .await;
        let refused = source.delete(&entry("ro/f")).await;
        assert!(
            matches!(refused, Err(Error::NoPermission { .. })),
            "{}: a folder that may not be written keeps its entry: {refused:?}",
            place.name
        );
        assert!(
            place.has("ro/f").await,
            "{}: the entry should stay",
            place.name
        );
        tracing::info!(place = place.name, "deleted");
        place.close().await;
    }
}

/// - A name that holds quotes, a command, or a leading dash is only a name, in every action
///
/// # Example
/// - Input: ten hostile names, each made, renamed, moved, measured, and deleted
/// - Output: the run logs `hostile_names_done`, no command ran, and the canary file is whole
#[tokio::test(flavor = "multi_thread")]
async fn hostile_names_are_only_names() {
    let name_list = [
        "x'y\"z",
        "a $(touch pwned) `touch pwned2`; touch pwned3",
        "-rf",
        "--help",
        "*",
        "with space ",
        "new\nline",
        "semi;colon|pipe&amp",
        "back\\slash",
        "üñí-文字",
        "-",
        ".hidden",
    ];
    for place in open_places("hostile_names_are_only_names").await {
        let source = &place.source;
        place.run("printf keep > canary; mkdir dir", &[]).await;
        for name in name_list {
            source
                .create_file(&entry(name))
                .await
                .expect("a hostile name should be made as it is");
            let renamed = source
                .rename(&entry(name), &format!("{name}.r"))
                .await
                .expect("a hostile name should be renamed");
            let moved = source
                .move_to(&renamed, &entry("dir"))
                .await
                .expect("a hostile name should be moved");
            let in_dir = source
                .measure(&entry("dir"))
                .await
                .expect("the folder should be measured");
            assert_eq!(
                in_dir.item_count, 1,
                "{}: {name:?} should count once",
                place.name
            );
            source
                .delete(&moved)
                .await
                .expect("a hostile name should be deleted");
            source
                .create_folder(&entry(name))
                .await
                .expect("a hostile folder name should be made");
            source
                .delete(&entry(name))
                .await
                .expect("a hostile folder should be deleted");
        }
        let hook = place
            .run(
                "for f in pwned pwned2 pwned3; do if [ -e \"$f\" ] || [ -e \"$HOME/$f\" ]; then echo \"$f\"; fi; done",
                &[],
            )
            .await;
        assert_eq!(
            hook, "",
            "{}: no hostile name should run as a command",
            place.name
        );
        assert_eq!(
            (
                place.entry_count(".").await,
                place.run("cat canary", &[]).await.as_str()
            ),
            (2, "keep"),
            "{}: only the canary and the folder should be left",
            place.name
        );
        tracing::info!(
            place = place.name,
            name_count = name_list.len(),
            "hostile_names_done"
        );
        place.close().await;
    }
}

/// - The system trash takes an item, which only a person who wants it in their trash may ask for
/// - It skips itself unless `FOLIO_TEST_SYSTEM_TRASH` is set, since it fills the operator's own trash
///
/// # Example
/// - Input: `FOLIO_TEST_SYSTEM_TRASH=1` and a new file in a temporary folder
/// - Output: the run logs `system_trash_used`, and the file is no longer in the folder
#[tokio::test(flavor = "multi_thread")]
async fn system_trash_takes_an_item() {
    sysconf::init_logging();
    if std::env::var_os("FOLIO_TEST_SYSTEM_TRASH").is_none() {
        tracing::warn!(
            test = "system_trash_takes_an_item",
            reason = "would_fill_the_operators_trash",
            "test_skipped"
        );
        return;
    }
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let source = FolderSource::open_local(temp.path())
        .await
        .expect("the folder should open");
    let name = format!("folio-test-trash-{}", std::process::id());
    source
        .create_file(&entry(&name))
        .await
        .expect("the file should be made");
    let removal = source
        .delete(&entry(&name))
        .await
        .expect("the file should be trashed");
    assert_eq!(
        removal,
        Removal::Trashed,
        "the system trash should take the file"
    );
    assert!(
        !temp.path().join(&name).exists(),
        "the file should have left the folder"
    );
    tracing::info!(name, "system_trash_used");
}

//////////////////////////////////////////////////////////////////////
// FILE STREAM TESTS
//////////////////////////////////////////////////////////////////////

/// - A file is handed out in chunks that add up to it, and progress counts against its size
///
/// # Example
/// - Input: a file of 1,300,000 bytes
/// - Output: the run logs `stream_read` with the chunk count, and the bytes equal `read_file`
#[tokio::test(flavor = "multi_thread")]
async fn stream_hands_out_the_file() {
    const BIG: u64 = 1_300_000;
    for place in open_places("stream_hands_out_the_file").await {
        let source = &place.source;
        place
            .run("head -c 1300000 /dev/urandom > big.bin; : > empty; ln -s big.bin biglink; mkdir sub", &[])
            .await;
        let mut stream = source
            .read_stream(&entry("big.bin"), 2 * BIG)
            .await
            .expect("the stream should open");
        assert_eq!(
            stream.byte_count(),
            BIG,
            "{}: the total is known at the start",
            place.name
        );
        assert_eq!(
            stream.stamp().byte_count,
            BIG,
            "{}: the stamp holds the size",
            place.name
        );
        let mut content = Vec::new();
        let mut chunk_count = 0;
        while let Some(chunk) = stream.next_chunk().await.expect("a chunk should come") {
            assert!(
                !chunk.is_empty() && chunk.len() <= STREAM_CHUNK_BYTE_COUNT,
                "{}: a chunk should be filled and no larger than the limit",
                place.name
            );
            content.extend_from_slice(&chunk);
            chunk_count += 1;
            assert_eq!(
                stream.read_byte_count(),
                u64::try_from(content.len()).expect("the count fits"),
                "{}: progress should count the bytes handed out",
                place.name
            );
        }
        let whole = source
            .read_file(&entry("big.bin"), 2 * BIG)
            .await
            .expect("the file should be read");
        assert_eq!(
            content, whole.content,
            "{}: the chunks should add up to the file",
            place.name
        );
        assert!(
            chunk_count >= 5,
            "{}: 1.3 MB needs at least 5 chunks",
            place.name
        );
        assert!(
            matches!(stream.next_chunk().await, Ok(None)),
            "{}: a stream that ended stays ended",
            place.name
        );
        let mut linked = source
            .read_stream(&entry("biglink"), 2 * BIG)
            .await
            .expect("a link to a file should stream");
        let mut linked_count = 0;
        while let Some(chunk) = linked.next_chunk().await.expect("a chunk should come") {
            linked_count += chunk.len();
        }
        assert_eq!(
            linked_count,
            content.len(),
            "{}: a link streams its target",
            place.name
        );
        let mut empty = source
            .read_stream(&entry("empty"), 10)
            .await
            .expect("an empty file should stream");
        assert!(
            matches!(empty.next_chunk().await, Ok(None)) && empty.byte_count() == 0,
            "{}: an empty file has no chunk",
            place.name
        );
        tracing::info!(place = place.name, chunk_count, "stream_read");
        place.close().await;
    }
}

/// - A stream refuses what is too large, missing, or no file, and stops when it is dropped
///
/// # Example
/// - Input: a file over the limit, a folder, a missing name, and a stream dropped after one chunk
/// - Output: the run logs `stream_refused`, and the next stream still works
#[tokio::test(flavor = "multi_thread")]
async fn stream_refuses_and_stops() {
    for place in open_places("stream_refuses_and_stops").await {
        let source = &place.source;
        place
            .run("head -c 3000000 /dev/urandom > big.bin; mkdir sub", &[])
            .await;
        let large = source.read_stream(&entry("big.bin"), 1000).await;
        assert!(
            matches!(
                &large,
                Err(Error::TooLarge {
                    byte_count: 3_000_000,
                    max_byte_count: 1000,
                    ..
                })
            ),
            "{}: a file over the limit should be refused before its first byte: {large:?}",
            place.name
        );
        for (name, is_missing) in [("gone", true), ("sub", false), ("", false)] {
            let outcome = source.read_stream(&entry(name), 1000).await;
            assert!(
                if is_missing {
                    matches!(outcome, Err(Error::NotFound { .. }))
                } else {
                    matches!(outcome, Err(Error::NotAFile { .. }))
                },
                "{}: {name:?} should be refused: {outcome:?}",
                place.name
            );
        }
        let mut dropped = source
            .read_stream(&entry("big.bin"), 4_000_000)
            .await
            .expect("the stream should open");
        dropped.next_chunk().await.expect("a chunk should come");
        drop(dropped);
        let mut again = source
            .read_stream(&entry("big.bin"), 4_000_000)
            .await
            .expect("a new stream should open after a drop");
        let mut byte_count = 0;
        while let Some(chunk) = again.next_chunk().await.expect("a chunk should come") {
            byte_count += chunk.len();
        }
        assert_eq!(
            byte_count, 3_000_000,
            "{}: the new stream should be whole",
            place.name
        );
        tracing::info!(place = place.name, "stream_refused");
        place.close().await;
    }
}

/// - A file that grows or shrinks while it is read ends its stream with `Error::Changed`
///
/// # Example
/// - Input: a file of 3,000,000 bytes that gets 4 more, and another that is cut to 1,000,000
/// - Output: the run logs `stream_changed`, and the last call is `Error::Changed`
#[tokio::test(flavor = "multi_thread")]
async fn stream_notices_a_changed_file() {
    for place in open_places("stream_notices_a_changed_file").await {
        let source = &place.source;
        place
            .run(
                "head -c 3000000 /dev/urandom > grow.bin; head -c 3000000 /dev/urandom > cut.bin",
                &[],
            )
            .await;
        let mut grow = source
            .read_stream(&entry("grow.bin"), 4_000_000)
            .await
            .expect("the stream should open");
        let mut cut = source
            .read_stream(&entry("cut.bin"), 4_000_000)
            .await
            .expect("the stream should open");
        place
            .run(
                "printf more >> grow.bin; dd if=/dev/null of=cut.bin bs=1 count=0 seek=1000000 2>/dev/null",
                &[],
            )
            .await;
        for (name, stream) in [("grow", &mut grow), ("cut", &mut cut)] {
            let outcome = loop {
                match stream.next_chunk().await {
                    Ok(Some(_)) => {}
                    other => break other,
                }
            };
            assert!(
                matches!(outcome, Err(Error::Changed { .. })),
                "{}: a file that {name}s should end its stream as Changed: {outcome:?}",
                place.name
            );
            assert!(
                matches!(stream.next_chunk().await, Ok(None)),
                "{}: a stream that failed stays ended",
                place.name
            );
        }
        tracing::info!(place = place.name, "stream_changed");
        place.close().await;
    }
}
