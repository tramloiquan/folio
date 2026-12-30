//! smoke_environment_search.rs — finds the uv environments of a notebook, here and on a server
//! - The local folders are made for each test, and no Python of them ever runs
//! - The remote tests use the test servers of `docker/docker-compose.yml`

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs::{self, Permissions},
    os::unix::fs::{PermissionsExt, symlink},
    path::Path,
};

use notebook_runner::{
    EnvironmentSearch, Error, Machine, NotebookPlace, NotebookRunner, SetupCommand, SetupFix,
};
use ssh_connection::{HostAddress, LoginEvent, ServerCommand, SshConnection, SshFiles, SshOptions};
use tempfile::TempDir;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes an environment as uv leaves it, without a Python of its own
///
/// # Arguments
/// - `folder`: the folder that gets the `.venv`
/// - `name`: the `prompt` of its `pyvenv.cfg`
/// - `python`: what `bin/python` leads to
///
/// # Example
/// - Input: `research` with `/bin/sh`
/// - Output: an environment that can run
fn write_environment(folder: &Path, name: &str, python: &str) {
    let venv = folder.join(".venv");
    fs::create_dir_all(venv.join("bin")).expect("the environment should be made");
    symlink(python, venv.join("bin/python")).expect("the link should be made");
    fs::write(
        venv.join("pyvenv.cfg"),
        format!("home = /usr/bin\nversion_info = 3.12.8\nprompt = {name}\n"),
    )
    .expect("the file should be written");
}

/// - Searches for a notebook on this computer
///
/// # Arguments
/// - `root`: the opened folder
/// - `notebook_path`: the notebook inside it
///
/// # Returns
/// - what the search found
///
/// # Errors
/// - the errors of the search
///
/// # Example
/// - Input: a project, and `notebooks/a.ipynb`
/// - Output: its environment
async fn search_local(root: &Path, notebook_path: &str) -> Result<EnvironmentSearch, Error> {
    let place = NotebookPlace {
        root_path: root.display().to_string(),
        notebook_path: notebook_path.to_owned(),
        connection: None,
    };
    NotebookRunner::new(root.join("bytecode"))
        .search_environments(&place)
        .await
}

/// - Logs in to a test server with files made for this one test, or says why the test skips itself
///
/// # Arguments
/// - `test`: the name of the test
/// - `port_key`: the config key of the server's port
///
/// # Returns
/// - the folder of the files, and the open connection
///
/// # Example
/// - Input: `FOLIO_TEST_SSH_PORT`
/// - Output: a connection to the test server
async fn log_in(test: &str, port_key: &str) -> Option<(TempDir, SshConnection)> {
    sysconf::init_logging();
    let (Ok(port), Ok(password)) = (
        sysconf::conf(port_key),
        sysconf::conf("FOLIO_TEST_SSH_PASSWORD"),
    ) else {
        tracing::warn!(test, reason = "no_test_servers", "test_skipped");
        return None;
    };
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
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
    let mut login = connection.log_in().await.expect("the login should start");
    while !matches!(
        login.next_event().await.expect("the login should go on"),
        LoginEvent::Connected
    ) {}
    Some((temp, connection))
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK RUNNER TESTS
//////////////////////////////////////////////////////////////////////

/// - Every environment up to the opened folder is found, nearest first, and none above it
/// - One whose Python is gone stays in the list as broken
///
/// # Example
/// - Input: environments in the opened folder, one below it, and one above it
/// - Output: the run logs `searched` with the two inside
#[tokio::test]
async fn local_search_nearest_first() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    let root = temp.path().join("research files");
    let near = root.join("notebooks/daily");
    fs::create_dir_all(&near).expect("the folders should be made");
    write_environment(temp.path(), "above", "/bin/sh");
    write_environment(&root, "research", "/bin/sh");
    write_environment(&root.join("notebooks"), "gone", "/no/such/python");
    write_environment(&near, "'daily'", "/bin/sh");
    let search = search_local(&root, "notebooks/daily/a.ipynb")
        .await
        .expect("the search should work");
    tracing::info!(?search, "searched");
    let found: Vec<_> = search
        .environment_list
        .iter()
        .map(|one| (one.folder.as_str(), one.name.as_str(), one.is_broken))
        .collect();
    assert_eq!(
        found,
        [
            ("notebooks/daily", "daily", false),
            ("notebooks", "gone", true),
            ("", "research", false)
        ],
        "the nearest should come first, and nothing from above the opened folder"
    );
    assert!(
        search
            .environment_list
            .iter()
            .all(|one| one.python_version.as_deref() == Some("3.12.8") && !one.has_ipykernel),
        "each should name its version, and that it has no ipykernel"
    );
    assert_eq!(search.fix, None, "one that runs needs no fix");
    assert_eq!(search.machine, Machine::ThisComputer, "the machine");
    assert!(
        matches!(
            search_local(&root, "../a.ipynb").await,
            Err(Error::BadPath { .. })
        ),
        "a notebook outside the folder should be refused"
    );
}

/// - With no environment that runs, the search names the command that makes one, and makes none
///
/// # Example
/// - Input: a project, an empty folder, and two environments whose Python is gone
/// - Output: the run logs `fix_named` for each
#[tokio::test]
async fn local_search_names_the_fix() {
    sysconf::init_logging();
    let temp = tempfile::tempdir().expect("a temporary folder should be made");
    for (name, is_project, is_broken, command, folder) in [
        ("project", true, false, SetupCommand::UvSync, ""),
        ("empty", false, false, SetupCommand::UvVenv, "notebooks"),
        ("broken_project", true, true, SetupCommand::UvSync, ""),
        ("broken", false, true, SetupCommand::UvVenv, ""),
    ] {
        let root = temp.path().join(name);
        fs::create_dir_all(root.join("notebooks")).expect("the folders should be made");
        if is_project {
            fs::write(root.join("pyproject.toml"), "").expect("the project should be written");
        }
        if is_broken {
            write_environment(&root, name, "/no/such/python");
        }
        let search = search_local(&root, "notebooks/a.ipynb")
            .await
            .expect("the search should work");
        tracing::info!(name, fix = ?search.fix, "fix_named");
        assert_eq!(
            search.fix,
            Some(SetupFix {
                command,
                folder: folder.to_owned()
            }),
            "the fix of {name}"
        );
        assert_eq!(
            root.join(".venv").exists(),
            is_broken,
            "a search should make no environment in {name}"
        );
    }
}

/// - One command finds the environment on the server, its version, and uv
/// - A name that a shell could run is searched as a name
///
/// # Example
/// - Input: `~/notebook_project` of the test server
/// - Output: the run logs `searched` with one environment
#[tokio::test(flavor = "multi_thread")]
async fn remote_search_one_command() {
    let Some((_temp, connection)) = log_in("remote_search", "FOLIO_TEST_SSH_PORT").await else {
        return;
    };
    let runner = NotebookRunner::new("/nowhere".into());
    let place = |root_path: &str, notebook_path: &str| NotebookPlace {
        root_path: root_path.to_owned(),
        notebook_path: notebook_path.to_owned(),
        connection: Some(connection.clone()),
    };
    let search = runner
        .search_environments(&place(
            "/home/folio/notebook_project",
            "notebooks/deep/a.ipynb",
        ))
        .await
        .expect("the search should work");
    let hostile = "it's $(touch /tmp/folio_x) `id`";
    let hostile_search = runner
        .search_environments(&place("/home/folio", &format!("{hostile}/a.ipynb")))
        .await
        .expect("a strange name should be searched");
    let trace = connection
        .run_command(&ServerCommand::new("ls /tmp/folio_x"), 1000)
        .await
        .expect("the command should run");
    connection.close().await;
    tracing::info!(?search, ?hostile_search, "searched");
    let [environment] = search.environment_list.as_slice() else {
        panic!("one environment should be found: {search:?}");
    };
    assert_eq!(environment.folder, "", "it is in the opened folder");
    assert_eq!(environment.name, "notebook-project", "its name");
    assert!(
        environment
            .python_version
            .as_deref()
            .is_some_and(|version| version.starts_with("3.12.")),
        "its version"
    );
    assert!(!environment.has_ipykernel, "it has no ipykernel");
    assert_eq!(
        search.uv_path.as_deref(),
        Some("/home/folio/.local/bin/uv"),
        "uv should be found where its installer puts it"
    );
    assert_eq!(
        hostile_search.fix,
        Some(SetupFix {
            command: SetupCommand::UvVenv,
            folder: hostile.to_owned()
        }),
        "the strange folder should be named as it is"
    );
    assert_ne!(trace.exit_code, Some(0), "the name should have run nothing");
}

/// - A server without uv says so
///
/// # Example
/// - Input: the jump host of the test servers
/// - Output: the run logs `searched` with no uv
#[tokio::test(flavor = "multi_thread")]
async fn remote_search_without_uv() {
    let Some((_temp, connection)) = log_in("remote_no_uv", "FOLIO_TEST_SSH_JUMP_PORT").await else {
        return;
    };
    let search = NotebookRunner::new("/nowhere".into())
        .search_environments(&NotebookPlace {
            root_path: "/home/folio/notebook_project".to_owned(),
            notebook_path: "a.ipynb".to_owned(),
            connection: Some(connection.clone()),
        })
        .await
        .expect("the search should work");
    connection.close().await;
    tracing::info!(?search, "searched");
    assert_eq!(search.uv_path, None, "no uv should be found");
    assert_eq!(search.environment_list.len(), 1, "the environment is there");
}
