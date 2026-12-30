//! ssh_files.rs — which SSH files count, and the settings file that Folio puts before them
//! - The first value the SSH program finds wins, so the operator's file cannot change a line of Folio

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{fs, path::Path, path::PathBuf};

use crate::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The operator's record of host keys; the SSH program reads `~` from the account, not from `HOME`
const OPERATOR_KNOWN_HOSTS: &str = "~/.ssh/known_hosts";

/// The operator's SSH settings
const OPERATOR_SETTINGS: &str = "~/.ssh/config";

/// The settings of the whole computer, which the SSH program skips once it is given a file
const SYSTEM_SETTINGS: &str = "/etc/ssh/ssh_config";

/// Lines that hold for the server and for every jump host, whatever the operator's file says
const FIXED_SETTINGS: &str = "\
StrictHostKeyChecking ask
VerifyHostKeyDNS no
NoHostAuthenticationForLocalhost no
UpdateHostKeys no
FingerprintHash sha256
AddKeysToAgent no
ClearAllForwardings yes
BatchMode no
ConnectTimeout 0
ServerAliveInterval 15
ServerAliveCountMax 2
ControlMaster no
ControlPath none
ControlPersist no
RemoteCommand none
ForkAfterAuthentication no
";

/// Known only to the SSH program of macOS; any other one stops at it
const KEYCHAIN_SETTING: &str = "UseKeychain no\n";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The known hosts file and the SSH settings that a login uses
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshFiles {
    known_hosts: String,
    settings: String,
}

impl SshFiles {
    /// - Names the operator's own files, the only ones a released Folio can use
    ///
    /// # Returns
    /// - `~/.ssh/known_hosts` and `~/.ssh/config`
    ///
    /// # Example
    /// - Input: `SshFiles::operator()`
    /// - Output: a login that reads and records keys as the operator's terminal does
    pub fn operator() -> Self {
        Self {
            known_hosts: OPERATOR_KNOWN_HOSTS.to_owned(),
            settings: OPERATOR_SETTINGS.to_owned(),
        }
    }

    /// - Names temporary files, so a test never touches the operator's
    /// - Exists only in a debug build, so no installed Folio can be turned away from the real files
    ///
    /// # Arguments
    /// - `known_hosts`: the file that takes the accepted host keys; it may be missing
    /// - `settings`: the SSH settings that stand in for `~/.ssh/config`
    ///
    /// # Returns
    /// - the files
    ///
    /// # Errors
    /// - `Error::BadSettings` for a relative path, or one with a sign that the SSH program expands
    ///
    /// # Example
    /// - Input: `/tmp/t1/known_hosts` and `/tmp/t1/config`
    /// - Output: a login that writes only below `/tmp/t1`
    #[cfg(debug_assertions)]
    pub fn for_test(known_hosts: &Path, settings: &Path) -> Result<Self, Error> {
        let as_text = |path: &Path| {
            path.to_str()
                .filter(|text| is_plain_path(text))
                .map(str::to_owned)
                .ok_or_else(|| Error::BadSettings {
                    message: format!("{} is not a plain path", path.display()),
                })
        };
        Ok(Self {
            known_hosts: as_text(known_hosts)?,
            settings: as_text(settings)?,
        })
    }

    /// - Writes Folio's settings file: its own lines, then the operator's file, then the system's
    ///
    /// # Arguments
    /// - `path`: a new file in the private folder of a login
    ///
    /// # Errors
    /// - `Error::Io` when the file cannot be written
    ///
    /// # Example
    /// - Input: the operator's files
    /// - Output: a file whose first line is `StrictHostKeyChecking ask`, and whose last includes
    ///   `/etc/ssh/ssh_config`
    pub(crate) fn write_settings(&self, path: &Path) -> Result<(), Error> {
        let keychain = if cfg!(target_os = "macos") {
            KEYCHAIN_SETTING
        } else {
            ""
        };
        let text = format!(
            "{FIXED_SETTINGS}{keychain}UserKnownHostsFile {}\nInclude {}\nInclude {SYSTEM_SETTINGS}\n",
            self.known_hosts, self.settings
        );
        fs::write(path, text).map_err(Error::io("write the SSH settings of the login"))
    }

    /// - Gives the place of the known hosts file on the disk
    ///
    /// # Returns
    /// - the path, or `None` when the operator's home folder is not known
    ///
    /// # Example
    /// - Input: the operator's files
    /// - Output: `/Users/ann/.ssh/known_hosts`
    pub(crate) fn known_hosts_path(&self) -> Option<PathBuf> {
        expand_home(&self.known_hosts)
    }

    /// - Gives the place of the SSH settings on the disk
    ///
    /// # Returns
    /// - the path, or `None` when the operator's home folder is not known
    ///
    /// # Example
    /// - Input: the operator's files
    /// - Output: `/Users/ann/.ssh/config`
    pub(crate) fn settings_path(&self) -> Option<PathBuf> {
        expand_home(&self.settings)
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Puts the operator's home folder in place of a leading `~/`
///
/// # Arguments
/// - `text`: a path as the SSH settings write it
///
/// # Returns
/// - the full path, or `None` when the home folder is not known
///
/// # Example
/// - Input: `~/.ssh/config`
/// - Output: `/Users/ann/.ssh/config`
pub(crate) fn expand_home(text: &str) -> Option<PathBuf> {
    match text.strip_prefix("~/") {
        Some(rest) => std::env::home_dir().map(|home| home.join(rest)),
        None => Some(PathBuf::from(text)),
    }
}

/// - Tells whether a path means the same to a shell, to the SSH settings, and to the disk
/// - The SSH program hands the path of the settings file to a shell when it starts a jump login
///
/// # Arguments
/// - `text`: the path
///
/// # Returns
/// - `true` for a full path of letters, digits, and `/ . _ -`, plus the `+` of some macOS folders
///
/// # Example
/// - Input: `/tmp/my folder`
/// - Output: `false`
pub(crate) fn is_plain_path(text: &str) -> bool {
    text.starts_with('/')
        && text
            .chars()
            .all(|letter| letter.is_ascii_alphanumeric() || "/._-+".contains(letter))
}
