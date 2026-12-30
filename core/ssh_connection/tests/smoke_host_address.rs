//! smoke_host_address.rs — checks which addresses reach the SSH program, and which files it may use

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::path::Path;

use ssh_connection::{Error, HostAddress, Secret, SshFiles};

//////////////////////////////////////////////////////////////////////
// SSH CONNECTION TESTS
//////////////////////////////////////////////////////////////////////

/// - An address keeps its parts, and reads back the same from its own text
///
/// # Example
/// - Input: `folio@web-01:2222`, and addresses without a user, without a port, and of IPv6
/// - Output: the run logs `address_read` for each
#[test]
fn address_is_read() {
    sysconf::init_logging();
    for (text, host) in [
        ("web-01", "web-01"),
        ("folio@web-01:2222", "web-01"),
        ("a.b@corp@10.0.0.5", "10.0.0.5"),
        ("folio@[::1]:2222", "::1"),
        ("fe80::1%en0", "fe80::1%en0"),
        ("máy-chủ", "máy-chủ"),
    ] {
        let address = HostAddress::parse(text).expect("a plain address should be accepted");
        tracing::info!(text, address = ?address, "address_read");
        assert_eq!(address.host(), host, "the host of {text} should be found");
        assert_eq!(address.to_string(), text, "{text} should be written back");
    }
}

/// - A text that could pass as an option, or that a shell could read as more, is refused
///
/// # Example
/// - Input: `-oProxyCommand=id`, and texts with spaces, control characters, or shell signs
/// - Output: the run logs `address_refused` for each
#[test]
fn unsafe_address_is_refused() {
    sysconf::init_logging();
    for text in [
        "",
        "-oProxyCommand=id",
        "folio@-oProxyCommand=id",
        "-l@web-01",
        "web 01",
        "web\t01",
        "web\n01",
        "web\u{7}",
        "web\u{202e}10",
        "web;id",
        "$(id)",
        "`id`",
        "web'01",
        "ssh://web-01",
        "@web-01",
        "folio@",
        "web-01:0",
        "web-01:+22",
        "web-01:99999",
        "web-01:",
        "[::1",
    ] {
        let outcome = HostAddress::parse(text);
        tracing::info!(text = ?text, outcome = ?outcome, "address_refused");
        assert!(
            matches!(outcome, Err(Error::BadAddress { .. })),
            "{text:?} should be refused"
        );
    }
}

/// - A secret is never printed, and one that would arrive cut is refused
///
/// # Example
/// - Input: `made-up`, then texts with a line break and with 1,001 letters
/// - Output: the run logs `secret_shown text=Secret(***)`
#[test]
fn secret_is_not_printed() {
    sysconf::init_logging();
    let secret = Secret::new("made-up".to_owned()).expect("a plain text should be accepted");
    let shown = format!("{secret:?}");
    tracing::info!(text = %shown, "secret_shown");
    assert_eq!(shown, "Secret(***)", "the text should stay hidden");
    for text in ["a\nb".to_owned(), "a\0b".to_owned(), "x".repeat(1_001)] {
        let err = Secret::new(text.clone()).expect_err("the SSH program would cut the text");
        assert!(
            !format!("{err:?} {err}").contains(&text),
            "the error should not hold the text"
        );
    }
}

/// - A test file is accepted only by a full and plain path, which the SSH program cannot expand
///
/// # Example
/// - Input: `known_hosts`, `/tmp/%h`, and `~/.ssh/config`
/// - Output: `Error::BadSettings` for each
#[test]
fn test_files_need_plain_paths() {
    sysconf::init_logging();
    let good = Path::new("/tmp/folio/config");
    assert!(
        SshFiles::for_test(good, good).is_ok(),
        "a full path should be accepted"
    );
    for text in ["known_hosts", "/tmp/%h", "~/.ssh/config", "/tmp/a b"] {
        let outcome = SshFiles::for_test(Path::new(text), good);
        tracing::info!(text, outcome = ?outcome, "test_file_refused");
        assert!(
            matches!(outcome, Err(Error::BadSettings { .. })),
            "{text} should be refused"
        );
    }
}
