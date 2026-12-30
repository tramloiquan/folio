//! smoke.rs — runs the text search and the file index on a folder of this computer and on one of a
//! server, and checks that a stopped search leaves nothing on the server
//! - Without the config keys of the test server, each case runs on this computer alone

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    os::unix::fs::PermissionsExt,
    time::{Duration, Instant},
};

use folder_source::{FolderSource, SearchQuery};
use search::{
    Error, FileIndex, MAX_FOUND_FILE_COUNT, MAX_MATCH_COUNT, SearchEvent, SearchRun, TextSearcher,
};
use ssh_connection::{HostAddress, LoginEvent, ServerCommand, SshConnection, SshFiles, SshOptions};
use tempfile::TempDir;
use tokio::{sync::Semaphore, time::sleep};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The server drops new logins at random once 10 are unfinished, and other test files log in too
static LOGIN_ROOM: Semaphore = Semaphore::const_new(3);

/// Fills the folder `$1` with the files of the cases; `big` has far more matches than a pipe holds
const FILL_SCRIPT: &str = r#"set -e
mkdir -p "$1/docs" "$1/notes" "$1/big" "$1/limit"
cd "$1"
printf 'a cat\nThe CAT sat\n' > docs/Plan.md
printf 'cat\n' > notes/plan-b.txt
printf 'dog\n' > notes/a.md
printf 'dog\n' > docs/notes.md
awk 'BEGIN { for (i = 0; i < 1000000; i++) print "findme" }' > big/lines.txt
awk -v n="$2" 'BEGIN { for (i = 0; i < n; i++) print "exact" }' > limit/exact.txt
"#;

/// Counts the `find` and `grep` programs whose arguments hold `$1`
const COUNT_SCRIPT: &str = r#"n=0
for p in /proc/[0-9]*; do
  c=$(tr '\0' ' ' 2>/dev/null <"$p/cmdline")
  case $c in "find . "*"$1"*|"grep "*"$1"*|*"/grep "*"$1"*) n=$((n+1)) ;; esac
done
echo $n"#;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// One login to the test server, with a folder made for one test
struct Server {
    #[expect(dead_code, reason = "holds the SSH files until the test ends")]
    temp: TempDir,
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
            let connection = make_connection(&temp, port, password).await;
            let mut server = Self {
                temp,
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
///
/// # Returns
/// - an open connection
///
/// # Example
/// - Input: the port and password of the test server
/// - Output: a connection that needed no operator
async fn make_connection(temp: &TempDir, port: &str, password: &str) -> SshConnection {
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
            "Host web\n  HostName 127.0.0.1\n  Port {port}\n  User folio\n  IdentityFile none\n  \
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

/// One folder to run a case on, with the server that holds it
struct Case {
    source: FolderSource,
    /// Removes the local folder when the case ends
    temp: Option<TempDir>,
    server: Option<Server>,
}

/// - Makes the folder of the cases on this computer, and on the server when one is configured
///
/// # Arguments
/// - `test`: the name of the test, for the skip line
///
/// # Returns
/// - one case for each machine
///
/// # Example
/// - Input: a machine with an empty `.env`
/// - Output: the local case alone
async fn case_list(test: &str) -> Vec<Case> {
    let limit = MAX_MATCH_COUNT.to_string();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let is_filled = std::process::Command::new("/bin/bash")
        .args(["-c", FILL_SCRIPT, "fill"])
        .arg(temp.path())
        .arg(&limit)
        .status()
        .expect("the shell should start")
        .success();
    assert!(is_filled, "the folder should be filled");
    let source = FolderSource::open_local(temp.path())
        .await
        .expect("the folder should open");
    let mut case_list = vec![Case {
        source,
        temp: Some(temp),
        server: None,
    }];
    if let Some(server) = Server::open(test).await {
        let folder = format!("{}/open", server.outer);
        server.run(FILL_SCRIPT, &[&folder, &limit]).await;
        let source = FolderSource::open_remote(&server.connection, &folder)
            .await
            .expect("the folder should open");
        case_list.push(Case {
            source,
            temp: None,
            server: Some(server),
        });
    }
    case_list
}

/// - Runs a shell script in the folder of a case
///
/// # Arguments
/// - `case`: the case
/// - `script`: a script that finds the folder in `"$1"`
///
/// # Example
/// - Input: `touch "$1/new.md"`
/// - Output: the folder holds `new.md`
async fn change_folder(case: &Case, script: &'static str) {
    let root = case.source.root_path().to_owned();
    match &case.server {
        Some(server) => {
            server.run(script, &[&root]).await;
        }
        None => {
            let is_done = std::process::Command::new("/bin/bash")
                .args(["-c", script, "change", &root])
                .status()
                .expect("the shell should start")
                .success();
            assert!(is_done, "the folder should change");
        }
    }
}

/// - Removes what a case made
///
/// # Arguments
/// - `case`: the case
///
/// # Example
/// - Input: a server case
/// - Output: its folder is gone and its login has ended
async fn close_case(case: Case) {
    drop(case.temp);
    if let Some(server) = case.server {
        server.close().await;
    }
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

/// - Reads a run to its end
///
/// # Arguments
/// - `run`: the running search
///
/// # Returns
/// - the matches as `path:line`, sorted, and every other event in its order
///
/// # Example
/// - Input: a search for `sat`
/// - Output: `["docs/Plan.md:2"]`, then `Started` and `Done`
async fn collect(mut run: SearchRun) -> (Vec<String>, Vec<SearchEvent>) {
    let mut place_list = Vec::new();
    let mut other_list = Vec::new();
    while let Some(event) = run.next_event().await {
        match event.expect("the search should go on") {
            SearchEvent::Match(found) => {
                place_list.push(format!("{}:{}", found.path, found.line_number));
            }
            other => other_list.push(other),
        }
    }
    place_list.sort();
    (place_list, other_list)
}

/// - Gives the paths that quick open finds for a text
///
/// # Arguments
/// - `index`: the file index
/// - `text`: the typed text
///
/// # Returns
/// - the paths, best first, each with the text it marks
///
/// # Example
/// - Input: `plan`
/// - Output: `("docs/Plan.md", "Plan")` and so on
async fn found(index: &FileIndex, text: &str) -> Vec<(String, String)> {
    index
        .find(text)
        .await
        .expect("the files should be found")
        .file_list
        .into_iter()
        .map(|file| {
            let marked = file.path.as_str()[file.range].to_owned();
            (file.path.as_str().to_owned(), marked)
        })
        .collect()
}

//////////////////////////////////////////////////////////////////////
// SEARCH TESTS
//////////////////////////////////////////////////////////////////////

/// - A search gives its matches between a start and an end, follows both switches, and reports a
///   pattern that cannot be used as a message
///
/// # Example
/// - Input: `cat`, `CAT` with match case, `^a c.t$` as a regular expression, and `a(`
/// - Output: the run logs `searched` for each, on both machines
#[tokio::test(flavor = "multi_thread")]
async fn search_streams_matches_and_messages() {
    sysconf::init_logging();
    let started = SearchEvent::Started {
        uses_extended_patterns: false,
    };
    let done = SearchEvent::Done { is_cut: false };
    for case in case_list("search_streams_matches_and_messages").await {
        let searcher = TextSearcher::new(case.source.clone());
        let query_list: [(SearchQuery, &[&str]); 4] = [
            (
                query("cat", ""),
                &["docs/Plan.md:1", "docs/Plan.md:2", "notes/plan-b.txt:1"],
            ),
            (query("CAT", "c"), &["docs/Plan.md:2"]),
            (query("^a c.t$", "r"), &["docs/Plan.md:1"]),
            (query("no such words", ""), &[]),
        ];
        for (query, expected_list) in query_list {
            let pattern = query.pattern.clone();
            let (place_list, other_list) = collect(searcher.start(query)).await;
            tracing::info!(host = case.source.host(), pattern, ?place_list, "searched");
            assert_eq!(place_list, expected_list, "the lines of {pattern:?}");
            assert_eq!(other_list, [started.clone(), done.clone()], "start and end");
        }
        for pattern in ["a(", ""] {
            let (place_list, other_list) = collect(searcher.start(query(pattern, "r"))).await;
            tracing::info!(
                host = case.source.host(),
                pattern,
                ?other_list,
                "bad_pattern"
            );
            assert!(place_list.is_empty(), "a bad pattern finds nothing");
            assert!(
                matches!(&other_list[..], [SearchEvent::BadPattern { reason }] if !reason.is_empty()),
                "{pattern:?} should be a message"
            );
        }
        close_case(case).await;
    }
}

/// - A search stops at the limit and says so, and says nothing of it when the matches fit exactly
///
/// # Example
/// - Input: a folder with as many lines as the limit, then far more
/// - Output: `Done` with `is_cut` false, then true with `MAX_MATCH_COUNT` matches
#[tokio::test(flavor = "multi_thread")]
async fn search_stops_at_the_limit() {
    sysconf::init_logging();
    for case in case_list("search_stops_at_the_limit").await {
        let searcher = TextSearcher::new(case.source.clone());
        for (pattern, is_cut) in [("exact", false), ("findme", true)] {
            let (place_list, other_list) = collect(searcher.start(query(pattern, ""))).await;
            tracing::info!(
                host = case.source.host(),
                pattern,
                count = place_list.len(),
                ?other_list,
                "limited"
            );
            assert_eq!(place_list.len(), MAX_MATCH_COUNT, "the limit of matches");
            assert_eq!(
                other_list.last(),
                Some(&SearchEvent::Done { is_cut }),
                "whether more were there"
            );
        }
        if let Some(server) = &case.server {
            let left = server.wait_for_count("findme", |count| count == 0).await;
            assert_eq!(left, 0, "a search at its limit leaves no program");
        }
        close_case(case).await;
    }
}

/// - A new search stops the one before it, although nobody reads that one; so do `stop`, dropping
///   the run, and dropping the searcher, each also on the server
///
/// # Example
/// - Input: searches over a file with a million matching lines, which nobody reads
/// - Output: a stopped run gives `None`, and no program is left on the server
#[tokio::test(flavor = "multi_thread")]
async fn stopped_search_gives_and_leaves_nothing() {
    sysconf::init_logging();
    for case in case_list("stopped_search_gives_and_leaves_nothing").await {
        let searcher = TextSearcher::new(case.source.clone());
        for way in ["new_search", "stop", "drop_run", "drop_searcher"] {
            let searcher_of_way = TextSearcher::new(case.source.clone());
            let mut run = searcher_of_way.start(query("findme", ""));
            let first = run.next_event().await;
            assert!(
                matches!(first, Some(Ok(SearchEvent::Started { .. }))),
                "the search should run"
            );
            if let Some(server) = &case.server {
                let running = server.wait_for_count("findme", |count| count > 0).await;
                assert!(running > 0, "the server should be searching");
            }
            match way {
                "new_search" => {
                    let (place_list, _) = collect(searcher_of_way.start(query("sat", ""))).await;
                    assert_eq!(place_list, ["docs/Plan.md:2"], "the new search works");
                    assert!(run.next_event().await.is_none(), "the old one is silent");
                }
                "stop" => {
                    searcher_of_way.stop();
                    assert!(run.next_event().await.is_none(), "a stopped one is silent");
                }
                "drop_run" => drop(run),
                _ => {
                    drop(searcher_of_way);
                    assert!(run.next_event().await.is_none(), "a dropped one is silent");
                }
            }
            if let Some(server) = &case.server {
                let left = server.wait_for_count("findme", |count| count == 0).await;
                tracing::info!(way, left, "search_stopped");
                assert_eq!(left, 0, "{way} leaves no program");
            }
        }
        // one after the other with no pause, as a fast typist does
        let _first = searcher.start(query("findme", ""));
        let _second = searcher.start(query("findme", ""));
        searcher.stop();
        let _third = searcher.start(query("findme", ""));
        let (place_list, _) = collect(searcher.start(query("sat", ""))).await;
        tracing::info!(host = case.source.host(), ?place_list, "last_search");
        assert_eq!(place_list, ["docs/Plan.md:2"], "the last search answers");
        close_case(case).await;
    }
}

/// - A search of a folder that is gone is an error, and not a search without a match
///
/// # Example
/// - Input: a folder that was deleted after it was opened
/// - Output: one error from the run, and one from the file index
#[tokio::test(flavor = "multi_thread")]
async fn gone_folder_is_an_error() {
    sysconf::init_logging();
    for case in case_list("gone_folder_is_an_error").await {
        change_folder(&case, "rm -rf -- \"$1\"").await;
        let searcher = TextSearcher::new(case.source.clone());
        let mut run = searcher.start(query("cat", ""));
        let event = run.next_event().await;
        let listed = FileIndex::new(case.source.clone()).find("a").await;
        tracing::info!(host = case.source.host(), ?event, "gone_folder");
        assert!(
            matches!(event, Some(Err(Error::Folder(_)))),
            "the search should fail"
        );
        assert!(run.next_event().await.is_none(), "nothing follows");
        assert!(listed.is_err(), "the list should fail");
        close_case(case).await;
    }
}

//////////////////////////////////////////////////////////////////////
// FILE INDEX TESTS
//////////////////////////////////////////////////////////////////////

/// - Files are found by a part of their path, a match in the name first, and the list is built
///   again only when it is marked or old
///
/// # Example
/// - Input: `plan` and `notes`, then a file made after the list
/// - Output: the run logs `found` on both machines
#[tokio::test(flavor = "multi_thread")]
async fn files_are_found_by_a_part_of_their_path() {
    sysconf::init_logging();
    let pair = |path: &str, marked: &str| (path.to_owned(), marked.to_owned());
    for case in case_list("files_are_found_by_a_part_of_their_path").await {
        let index = FileIndex::new(case.source.clone());
        index.load().await.expect("the files should be listed");
        let plan_list = found(&index, "plan").await;
        let notes_list = found(&index, "NOTES").await;
        tracing::info!(host = case.source.host(), ?plan_list, ?notes_list, "found");
        assert_eq!(
            plan_list,
            [
                pair("docs/Plan.md", "Plan"),
                pair("notes/plan-b.txt", "plan")
            ],
            "the shorter path first"
        );
        assert_eq!(
            notes_list,
            [
                pair("docs/notes.md", "notes"),
                pair("notes/a.md", "notes"),
                pair("notes/plan-b.txt", "notes"),
            ],
            "the name before the folder"
        );
        assert_eq!(
            found(&index, "s/a").await,
            [pair("notes/a.md", "s/a")],
            "a text over folder and name"
        );
        for text in ["", "zzz", ".*"] {
            assert!(
                found(&index, text).await.is_empty(),
                "{text:?} finds nothing"
            );
        }

        change_folder(&case, "printf x > \"$1/later.md\"").await;
        index.load().await.expect("the list should still stand");
        assert!(
            found(&index, "later").await.is_empty(),
            "a list that is up to date is not built again"
        );
        index.mark_outdated();
        assert!(
            found(&index, "later").await.is_empty(),
            "typing does not build the list again"
        );
        index.load().await.expect("the files should be listed");
        assert_eq!(
            found(&index, "later").await.len(),
            1,
            "a marked list is built again"
        );

        let ageing = FileIndex::with_list_life(case.source.clone(), Duration::ZERO);
        assert_eq!(found(&ageing, "older").await.len(), 0, "no such file yet");
        change_folder(&case, "printf x > \"$1/older.md\"").await;
        ageing.load().await.expect("the files should be listed");
        assert_eq!(
            found(&ageing, "older").await.len(),
            1,
            "an old list is built again"
        );

        change_folder(
            &case,
            "cd \"$1\" && for i in $(seq 1 60); do printf x > many-$i; done",
        )
        .await;
        ageing.load().await.expect("the files should be listed");
        let many = ageing
            .find("many-")
            .await
            .expect("the files should be found");
        tracing::info!(
            count = many.file_list.len(),
            is_list_cut = many.is_list_cut,
            "many"
        );
        assert_eq!(
            many.file_list.len(),
            MAX_FOUND_FILE_COUNT,
            "the limit of files"
        );
        assert!(!many.is_list_cut, "the list itself is whole");
        close_case(case).await;
    }
}
