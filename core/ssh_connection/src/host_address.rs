//! host_address.rs — the address of a server, checked before the SSH program sees it
//! - A text that could pass as an option, or that a shell could read as more than a name, is refused

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::fmt::{self, Display, Formatter};

use tokio::process::Command;

use crate::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Longer than any name on the internet, and short enough for an error message
const MAX_NAME_LENGTH: usize = 255;

/// Signs a host may hold beside letters and digits; `:` and `%` belong to IPv6 addresses
const HOST_SIGNS: &str = ".-_:%+@=,~";

/// Signs a user may hold beside letters and digits
const USER_SIGNS: &str = ".-_+@=,~";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A server the operator named: a host of the SSH settings or an address, with an optional user and port
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HostAddress {
    user: Option<String>,
    host: String,
    port: Option<u16>,
}

impl HostAddress {
    /// - Reads what the operator typed or picked, and refuses what is not plainly an address
    ///
    /// # Arguments
    /// - `text`: a host name, `user@host`, `host:port`, `user@host:port`, or `[IPv6]:port`
    ///
    /// # Returns
    /// - the address
    ///
    /// # Errors
    /// - `Error::BadAddress` for a leading dash, a space, a control character, a shell sign, or a
    ///   port outside `1` to `65535`
    ///
    /// # Example
    /// - Input: `folio@web-01:2222`
    /// - Output: user `folio`, host `web-01`, port `2222`
    pub fn parse(text: &str) -> Result<Self, Error> {
        let refuse = || Error::BadAddress {
            address: text.to_owned(),
        };
        let (user, place) = match text.rsplit_once('@') {
            Some((user, place)) => (Some(user), place),
            None => (None, text),
        };
        let (host, port) = if let Some(rest) = place.strip_prefix('[') {
            let (host, tail) = rest.split_once(']').ok_or_else(refuse)?;
            let port = match tail {
                "" => None,
                _ => Some(tail.strip_prefix(':').ok_or_else(refuse)?),
            };
            (host, port)
        } else {
            match place.split_once(':') {
                // more than one colon is a bare IPv6 address
                Some((host, port)) if !port.contains(':') => (host, Some(port)),
                _ => (place, None),
            }
        };
        let port = port
            .map(|digits| match digits.parse::<u16>() {
                Ok(port) if port > 0 && !digits.starts_with('+') => Ok(port),
                _ => Err(refuse()),
            })
            .transpose()?;
        if is_safe_name(host, HOST_SIGNS) && user.is_none_or(|user| is_safe_name(user, USER_SIGNS))
        {
            Ok(Self {
                user: user.map(str::to_owned),
                host: host.to_owned(),
                port,
            })
        } else {
            Err(refuse())
        }
    }

    /// - Gives the host as the operator wrote it, which names the machine on every screen
    ///
    /// # Returns
    /// - the host without user and port
    ///
    /// # Example
    /// - Input: the address `folio@web-01:2222`
    /// - Output: `web-01`
    pub fn host(&self) -> &str {
        &self.host
    }

    /// - Ends the arguments of an SSH command with this address
    /// - `--` closes the options first, so the SSH program can read the address as nothing else
    ///
    /// # Arguments
    /// - `command`: the command to complete
    ///
    /// # Example
    /// - Input: the address `folio@web-01:2222`
    /// - Output: the arguments `-p 2222 -- folio@web-01`
    pub(crate) fn add_to(&self, command: &mut Command) {
        if let Some(port) = self.port {
            command.args(["-p", &port.to_string()]);
        }
        command.arg("--").arg(match &self.user {
            Some(user) => format!("{user}@{}", self.host),
            None => self.host.clone(),
        });
    }
}

impl Display for HostAddress {
    /// - Writes the address so that `HostAddress::parse` reads the same one back
    ///
    /// # Arguments
    /// - `formatter`: where the text goes
    ///
    /// # Returns
    /// - whether the text could be written
    ///
    /// # Example
    /// - Input: host `::1` with port `22`
    /// - Output: `[::1]:22`
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        if let Some(user) = &self.user {
            write!(formatter, "{user}@")?;
        }
        match self.port {
            Some(port) if self.host.contains(':') => {
                write!(formatter, "[{}]:{port}", self.host)
            }
            Some(port) => write!(formatter, "{}:{port}", self.host),
            None if self.host.matches(':').count() == 1 => {
                write!(formatter, "[{}]", self.host)
            }
            None => write!(formatter, "{}", self.host),
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether a user or a host is a plain name
///
/// # Arguments
/// - `name`: the user or the host
/// - `sign_set`: the signs it may hold beside letters and digits
///
/// # Returns
/// - `false` for an empty or very long name, a leading dash, or any other sign
///
/// # Example
/// - Input: `-oProxyCommand=x`
/// - Output: `false`
fn is_safe_name(name: &str, sign_set: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_LENGTH
        && !name.starts_with('-')
        && name
            .chars()
            .all(|letter| letter.is_alphanumeric() || sign_set.contains(letter))
}
