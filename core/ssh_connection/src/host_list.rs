//! host_list.rs — the hosts of the operator's SSH settings, for the Start and Connect screens
//! - Only names are read here; what a name means is always the SSH program's answer

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use crate::{Error, HostAddress, SshFiles, ssh_files::expand_home};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The SSH program follows `Include` lines this deep, and then stops too
const MAX_INCLUDE_DEPTH: usize = 16;

/// More hosts than this help nobody pick one
const MAX_HOST_COUNT: usize = 1_000;

//////////////////////////////////////////////////////////////////////
// LIST HOSTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Splits one line of the SSH settings into its keyword and its values
///
/// # Arguments
/// - `line`: the line, with `=` or spaces after the keyword, and quotes around a value with spaces
///
/// # Returns
/// - the keyword in lowercase and the values, or `None` for an empty line or a comment
///
/// # Example
/// - Input: `Host web-01 "db 1" # main`
/// - Output: `("host", ["web-01", "db 1"])`
fn lh_split_line(line: &str) -> Option<(String, Vec<String>)> {
    let line = line.trim();
    let keyword_end = line
        .find(|letter: char| letter.is_whitespace() || letter == '=')
        .filter(|_| !line.starts_with('#'))?;
    let (keyword, rest) = line.split_at(keyword_end);
    let rest = rest.trim_start();
    let mut rest = rest.strip_prefix('=').unwrap_or(rest).trim_start();
    let mut value_list = Vec::new();
    while !rest.is_empty() && !rest.starts_with('#') {
        let (value, tail) = match rest.strip_prefix('"') {
            Some(quoted) => quoted.split_once('"').unwrap_or((quoted, "")),
            None => rest.split_once(char::is_whitespace).unwrap_or((rest, "")),
        };
        value_list.push(value.to_owned());
        rest = tail.trim_start();
    }
    Some((keyword.to_ascii_lowercase(), value_list))
}

/// - Adds the hosts of one settings file, and of the files it includes, in the order they stand
///
/// # Arguments
/// - `path`: the settings file; one that is missing or unreadable adds nothing
/// - `include_folder`: where an included file without a full path lies
/// - `depth`: how many files led here
/// - `host_list`: takes the names
///
/// # Example
/// - Input: a file with `Host web-01 *.lan` and `Include work`
/// - Output: `web-01`, then the hosts of `work`
fn lh_read_file(path: &Path, include_folder: &Path, depth: usize, host_list: &mut Vec<String>) {
    let content = fs::read(path)
        .inspect_err(|err| {
            if err.kind() != ErrorKind::NotFound {
                tracing::warn!(path = %path.display(), error = %err, "ssh_settings_unreadable");
            }
        })
        .unwrap_or_default();
    for line in String::from_utf8_lossy(&content).lines() {
        match lh_split_line(line) {
            Some((keyword, value_list)) if keyword == "host" => {
                for name in value_list {
                    let is_pattern = name.contains(['*', '?', '!']);
                    if !is_pattern
                        && HostAddress::parse(&name).is_ok_and(|address| address.host() == name)
                        && host_list.len() < MAX_HOST_COUNT
                        && !host_list.contains(&name)
                    {
                        host_list.push(name);
                    }
                }
            }
            Some((keyword, value_list)) if keyword == "include" && depth < MAX_INCLUDE_DEPTH => {
                let path_iter = value_list
                    .iter()
                    .filter_map(|value| expand_home(value))
                    .filter_map(|path| include_folder.join(path).to_str().map(str::to_owned))
                    .filter_map(|pattern| glob::glob(&pattern).ok())
                    .flat_map(|path_iter| path_iter.filter_map(Result::ok));
                for path in path_iter {
                    lh_read_file(&path, include_folder, depth + 1, host_list);
                }
            }
            _ => {}
        }
    }
}

/// - Lists the hosts that the operator can pick without typing
/// - Reads the operator's SSH settings and the files they include, and leaves out patterns
///
/// # Arguments
/// - `files`: which SSH settings count
///
/// # Returns
/// - each name once, in the order of the file; empty when there is no file
///
/// # Errors
/// - `Error::Io` when the reading was stopped
///
/// # Example
/// - Input: settings with `Host web-01 web-02` and `Host *`
/// - Output: `["web-01", "web-02"]`
pub async fn list_hosts(files: &SshFiles) -> Result<Vec<String>, Error> {
    let path = files.settings_path().unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        let include_folder = path.parent().map(PathBuf::from).unwrap_or_default();
        let mut host_list = Vec::new();
        lh_read_file(&path, &include_folder, 0, &mut host_list);
        tracing::info!(host_count = host_list.len(), "ssh_hosts_listed");
        host_list
    })
    .await
    .map_err(|err| Error::io("read the SSH settings")(err.into()))
}
