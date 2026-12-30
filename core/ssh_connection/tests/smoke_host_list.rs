//! smoke_host_list.rs — checks which hosts of the SSH settings the operator can pick

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::fs;

use ssh_connection::{SshFiles, list_hosts};

//////////////////////////////////////////////////////////////////////
// SSH CONNECTION TESTS
//////////////////////////////////////////////////////////////////////

/// - Hosts are listed in their order, with those of included files, and without patterns
///
/// # Example
/// - Input: a file with two hosts, a pattern, an unsafe name, and an `Include` with a pattern
/// - Output: the run logs `hosts_listed` with four names
#[tokio::test]
async fn hosts_are_listed() {
    sysconf::init_logging();
    let folder = tempfile::tempdir().expect("a temporary folder should be made");
    let settings = folder.path().join("config");
    fs::create_dir(folder.path().join("conf.d")).expect("the folder should be made");
    fs::write(
        folder.path().join("conf.d/work"),
        "host=db-01 web-01\nInclude config\n",
    )
    .expect("the included file should be written");
    fs::write(
        &settings,
        "# Host commented\nHost web-01 \"web-02\" # main\n  HostName 10.0.0.1\n\
         Host *.lan !x web-0? -oBad\nInclude conf.d/* missing\nMatch all\n  User a\nHost last\n",
    )
    .expect("the settings should be written");
    let files = SshFiles::for_test(&folder.path().join("known_hosts"), &settings)
        .expect("a temporary path should be plain");
    let host_list = list_hosts(&files)
        .await
        .expect("the settings should be read");
    tracing::info!(host_list = ?host_list, "hosts_listed");
    assert_eq!(
        host_list,
        ["web-01", "web-02", "db-01", "last"],
        "each plain name should be listed once"
    );

    fs::remove_file(&settings).expect("the settings should be deleted");
    let host_list = list_hosts(&files)
        .await
        .expect("a missing file is no failure");
    assert!(host_list.is_empty(), "no file should mean no host");
}
