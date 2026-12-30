//! route.rs — every machine a login passes through, in the order it reaches them
//! - The SSH program itself says what a name means, so jump hosts and patterns work as in a terminal

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{path::Path, time::Duration};

use tokio::time::timeout;

use crate::{Error, HostAddress, ssh_process::ssh_command};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The settings may run a program of the operator to decide, so the answer can take a moment
const SETTINGS_TIME_LIMIT: Duration = Duration::from_secs(10);

/// More jump hosts than anyone uses; a chain this long is a circle in the settings
const MAX_MACHINE_COUNT: usize = 10;

/// The port that the known hosts file leaves out
const DEFAULT_PORT: u16 = 22;

/// The SSH program cuts a user and a host to these lengths in its password question
const SHOWN_USER_LENGTH: usize = 30;
const SHOWN_HOST_LENGTH: usize = 128;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One machine of a login, as the SSH settings describe it
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Machine {
    /// The name the operator knows: a host of the settings, or the typed address
    pub(crate) name: String,
    pub(crate) port: u16,
    /// The user the SSH program logs in as, which a refused login names
    pub(crate) user: String,
    /// The name that questions and known hosts carry: the alias of the key, or the host name
    shown_host: String,
    has_key_alias: bool,
}

impl Machine {
    /// - Tells whether a password question of the SSH program is about this machine
    ///
    /// # Arguments
    /// - `user`: the user in the question
    /// - `host`: the host in the question
    ///
    /// # Returns
    /// - whether both are this machine's, cut the way the SSH program cuts them
    ///
    /// # Example
    /// - Input: `folio` and `10.0.0.5`, for a machine `web-01` with that user and host name
    /// - Output: `true`
    pub(crate) fn has_account(&self, user: &str, host: &str) -> bool {
        let is_start_of = |shown: &str, whole: &str, length: usize| {
            shown == whole || (shown.len() >= length && whole.starts_with(shown))
        };
        is_start_of(user, &self.user, SHOWN_USER_LENGTH)
            && is_start_of(host, &self.shown_host, SHOWN_HOST_LENGTH)
    }

    /// - Tells whether a host key question of the SSH program is about this machine
    ///
    /// # Arguments
    /// - `known_name`: the name as the known hosts file writes it, such as `[10.0.0.5]:2222`
    ///
    /// # Returns
    /// - whether it names this machine
    ///
    /// # Example
    /// - Input: `[10.0.0.5]:2222`, for a machine with that host name and port
    /// - Output: `true`
    pub(crate) fn has_known_name(&self, known_name: &str) -> bool {
        let own_name = if self.port == DEFAULT_PORT || self.has_key_alias {
            self.shown_host.clone()
        } else {
            format!("[{}]:{}", self.shown_host, self.port)
        };
        own_name.eq_ignore_ascii_case(known_name)
    }
}

//////////////////////////////////////////////////////////////////////
// FIND ROUTE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Asks the SSH program what the settings say about one address
///
/// # Arguments
/// - `settings_file`: Folio's settings file for this login
/// - `address`: the server or a jump host
///
/// # Returns
/// - the machine, and the jump hosts in front of it
///
/// # Errors
/// - `Error::BadSettings` with the words of the SSH program when it cannot use the settings
/// - `Error::BadAddress` when a jump host has no usable address
///
/// # Example
/// - Input: `inner`, with `ProxyJump jump` in the settings
/// - Output: the machine `inner`, and the address `jump`
async fn fr_read_machine(
    settings_file: &Path,
    address: &HostAddress,
) -> Result<(Machine, Vec<HostAddress>), Error> {
    let mut command = ssh_command();
    command.arg("-G").arg("-F").arg(settings_file);
    address.add_to(&mut command);
    let output = timeout(SETTINGS_TIME_LIMIT, command.output())
        .await
        .map_err(|_| Error::BadSettings {
            message: "a program that the settings start did not end".to_owned(),
        })?
        .map_err(Error::io("start the SSH program"))?;
    output
        .status
        .success()
        .then_some(())
        .ok_or_else(|| Error::BadSettings {
            message: String::from_utf8_lossy(&output.stderr)
                .lines()
                .next()
                .unwrap_or("the SSH program gave no reason")
                .to_owned(),
        })?;
    let text = String::from_utf8_lossy(&output.stdout);
    let value_of = |keyword: &str| {
        text.lines()
            .filter_map(|line| line.split_once(' '))
            .find(|(name, value)| *name == keyword && *value != "none")
            .map(|(_, value)| value.to_owned())
    };
    let key_alias = value_of("hostkeyalias");
    let jump_list = value_of("proxyjump")
        .unwrap_or_default()
        .split(',')
        .filter(|jump| !jump.is_empty())
        .map(|jump| HostAddress::parse(jump.trim_start_matches("ssh://").trim_end_matches('/')))
        .collect::<Result<Vec<_>, _>>()?;
    let machine = Machine {
        name: address.host().to_owned(),
        port: value_of("port")
            .and_then(|port| port.parse().ok())
            .unwrap_or(DEFAULT_PORT),
        user: value_of("user").unwrap_or_default(),
        has_key_alias: key_alias.is_some(),
        shown_host: key_alias
            .or_else(|| value_of("hostname"))
            .unwrap_or_else(|| address.host().to_owned()),
    };
    Ok((machine, jump_list))
}

/// - Lists every machine of a login, from the first jump host to the server
/// - Only the first jump host may bring jump hosts of its own, as in the SSH program
///
/// # Arguments
/// - `settings_file`: Folio's settings file for this login
/// - `address`: the server
///
/// # Returns
/// - the machines in the order the login reaches them; the last one is the server
///
/// # Errors
/// - the errors of `fr_read_machine`, and `Error::BadSettings` for jump hosts that form a circle
///
/// # Example
/// - Input: `inner`, reached through `jump`
/// - Output: the machines `jump` and `inner`
pub(crate) async fn find_route(
    settings_file: &Path,
    address: &HostAddress,
) -> Result<Vec<Machine>, Error> {
    let mut machine_list = Vec::new();
    let mut next_address = Some(address.clone());
    while let Some(address) = next_address {
        let (machine, jump_list) = fr_read_machine(settings_file, &address).await?;
        machine_list.push(machine);
        for jump in jump_list.iter().skip(1).rev() {
            machine_list.push(fr_read_machine(settings_file, jump).await?.0);
        }
        next_address = (machine_list.len() <= MAX_MACHINE_COUNT)
            .then(|| jump_list.into_iter().next())
            .ok_or_else(|| Error::BadSettings {
                message: format!("the jump hosts of {} form a circle", address.host()),
            })?;
    }
    machine_list.reverse();
    Ok(machine_list)
}
