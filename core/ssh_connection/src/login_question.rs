//! login_question.rs — the questions of a login, and who asks each one
//! - The name in a question is the one the SSH program wrote into it, so no server can borrow the
//!   name of another

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use tokio::sync::oneshot;

use crate::{Error, HostKeyChange, Secret, route::Machine};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Room for any real question, and little enough to show on a screen
const MAX_TEXT_LENGTH: usize = 1_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Who wants the password or passphrase
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Asker {
    /// A private key on this computer needs its passphrase
    KeyFile { path: String },
    /// An account on a server or a jump host needs its password
    Account {
        machine: String,
        user: String,
        host: String,
    },
    /// The server wrote the question itself, so its text proves nothing
    Server {
        machine: String,
        user: String,
        host: String,
        text: String,
    },
    /// The SSH program asks something else, such as the PIN of a security key
    Program { text: String },
}

/// The server shows a host key that is not recorded; dropping the question cancels the login
#[derive(Debug)]
pub struct HostKeyQuestion {
    pub machine: String,
    pub key_type: String,
    pub fingerprint: String,
    pub(crate) reply: oneshot::Sender<()>,
}

impl HostKeyQuestion {
    /// - Trusts exactly the key whose fingerprint the question holds, and has it recorded
    ///
    /// # Example
    /// - Input: the operator chose **Trust and connect**
    /// - Output: the login goes on, and the key is in the known hosts file
    pub fn trust(self) {
        // a login that ended meanwhile reports its own error
        let _ = self.reply.send(());
    }
}

/// Someone needs a password or passphrase; dropping the question cancels the login
#[derive(Debug)]
pub struct SecretQuestion {
    pub asker: Asker,
    /// The answer before this one was wrong
    pub is_retry: bool,
    pub(crate) reply: oneshot::Sender<Secret>,
}

impl SecretQuestion {
    /// - Hands over the typed text, which is overwritten as soon as the password helper has it
    ///
    /// # Arguments
    /// - `secret`: the password or passphrase; an empty passphrase skips the key
    ///
    /// # Example
    /// - Input: the right password
    /// - Output: the login goes on
    pub fn answer(self, secret: Secret) {
        // a login that ended meanwhile reports its own error, and drops the secret
        let _ = self.reply.send(secret);
    }
}

/// What a question of the SSH program turned out to be
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Prompt {
    HostKey {
        machine: String,
        key_type: String,
        fingerprint: String,
    },
    Secret(Asker),
}

//////////////////////////////////////////////////////////////////////
// READ PROMPT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Makes a text from outside fit for a screen: one line, no control characters, limited length
///
/// # Arguments
/// - `text`: the text
///
/// # Returns
/// - the clean text
///
/// # Example
/// - Input: `Code:\u{7}\n`
/// - Output: `Code:`
fn rp_clean_text(text: &str) -> String {
    text.chars()
        .take(MAX_TEXT_LENGTH)
        .map(|letter| if letter.is_control() { ' ' } else { letter })
        .collect::<String>()
        .trim()
        .to_owned()
}

/// - Reads the question about an unknown host key
///
/// # Arguments
/// - `prompt`: the whole question
/// - `route`: the machines that this question can be about
///
/// # Returns
/// - the machine, the kind of key, and its fingerprint
///
/// # Errors
/// - `Error::HostKeyChanged` when another kind of key is recorded for the host
/// - `Error::LoginFailed` when the question cannot be read, so nobody accepts what they cannot see
///
/// # Example
/// - Input: `The authenticity of host '10.0.0.5 (10.0.0.5)' can't be established. …`
/// - Output: the machine `web-01`, `ED25519`, and `SHA256:cijh…`
fn rp_read_host_key(prompt: &str, route: &[Machine]) -> Result<Prompt, Error> {
    let known_name = prompt
        .split_once('\'')
        .and_then(|(_, rest)| rest.split_once(" ("))
        .map_or("", |(known_name, _)| known_name);
    let machine = route
        .iter()
        .find(|machine| machine.has_known_name(known_name))
        .map_or_else(|| rp_clean_text(known_name), |machine| machine.name.clone());
    let key = prompt
        .lines()
        .find_map(|line| line.split_once(" key fingerprint is"))
        .map(|(key_type, rest)| {
            let fingerprint = rest.trim_start_matches(':').trim().trim_end_matches('.');
            (rp_clean_text(key_type), rp_clean_text(fingerprint))
        })
        .filter(|(_, fingerprint)| fingerprint.contains(':') && !fingerprint.contains(' '));
    match key {
        Some((_, fingerprint)) if prompt.contains("keys of different type are already known") => {
            Err(Error::HostKeyChanged(Box::new(HostKeyChange {
                machine,
                sent_fingerprint: fingerprint,
                recorded_key: None,
            })))
        }
        Some((key_type, fingerprint)) => Ok(Prompt::HostKey {
            machine,
            key_type,
            fingerprint,
        }),
        None => Err(Error::LoginFailed {
            machine,
            message: "Folio could not read the question about the host key".to_owned(),
        }),
    }
}

/// - Finds out what the SSH program asks, and for whom
/// - A question of the server always starts with the account in brackets, which the SSH program adds
///
/// # Arguments
/// - `prompt`: the question, as the password helper got it
/// - `route`: the machines that this question can be about, under the names the operator knows
///
/// # Returns
/// - the kind of question
///
/// # Errors
/// - the errors of `rp_read_host_key`
///
/// # Example
/// - Input: `folio@10.0.0.5's password: `
/// - Output: `Asker::Account` with the machine `web-01`
pub(crate) fn read_prompt(prompt: &str, route: &[Machine]) -> Result<Prompt, Error> {
    let machine_of = |user: &str, host: &str| {
        route
            .iter()
            .find(|machine| machine.has_account(user, host))
            .map_or_else(|| rp_clean_text(host), |machine| machine.name.clone())
    };
    let server_words = prompt
        .strip_prefix('(')
        .and_then(|rest| rest.split_once(") "))
        .and_then(|(account, text)| Some((account.rsplit_once('@')?, text)));
    let account = prompt
        .strip_suffix("'s password: ")
        .and_then(|account| account.rsplit_once('@'));
    let key_file = prompt
        .strip_prefix("Enter passphrase for key '")
        .and_then(|rest| rest.strip_suffix("': "));
    if prompt.starts_with("The authenticity of host ") {
        rp_read_host_key(prompt, route)
    } else if let Some(((user, host), text)) = server_words {
        Ok(Prompt::Secret(Asker::Server {
            machine: machine_of(user, host),
            user: rp_clean_text(user),
            host: rp_clean_text(host),
            text: rp_clean_text(text),
        }))
    } else if let Some((user, host)) = account {
        Ok(Prompt::Secret(Asker::Account {
            machine: machine_of(user, host),
            user: rp_clean_text(user),
            host: rp_clean_text(host),
        }))
    } else if let Some(path) = key_file {
        Ok(Prompt::Secret(Asker::KeyFile {
            path: rp_clean_text(path),
        }))
    } else {
        Ok(Prompt::Secret(Asker::Program {
            text: rp_clean_text(prompt),
        }))
    }
}
