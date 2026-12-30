//! server_command.rs — a command for the server, in a form no login shell can misread
//! - The login shell sees only fixed text and digits; a plain `sh` turns the digits back
//! - A marker before the result keeps a greeting of the server's start-up files apart from it

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use crate::Error;

//////////////////////////////////////////////////////////////////////
// MACROS
//////////////////////////////////////////////////////////////////////

/// The part of both decoders that defines `d`, which turns one encoded value back into bytes
macro_rules! decoder_head {
    () => {
        concat!(
            r#"d() { o=; for c in $(echo "${1#8}" | sed "s/.../& /g"); do o="$o\0$c"; done; "#,
            r#"printf %b/ "$o"; }; "#,
        )
    };
}

/// The part of both decoders that decodes each argument and runs the script
macro_rules! decoder_tail {
    () => {
        r#"for a; do shift; v=$(d "$a"); set -- "$@" "${v%/}"; done; s=$1; shift; eval "$s""#
    };
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// - Runs in `/bin/sh` on the server: prints the marker, decodes each argument, and runs the script
/// - Its text means the same inside single quotes in sh, bash, zsh, fish, and tcsh, so it holds no
///   single quote, no exclamation mark, and no double backslash
/// - Each value is `8` and then three octal digits per byte, so an empty value is still a value
/// - The `/` added while decoding keeps line breaks at the end of a name
const DECODER: &str = concat!(
    decoder_head!(),
    r#"echo "$1"; echo "$1" >&2; shift; "#,
    decoder_tail!()
);

/// - The same script without the marker, for a session whose output the operator reads
/// - The marker would show on the screen twice, since a terminal joins both streams
const QUIET_DECODER: &str = concat!(decoder_head!(), decoder_tail!());

/// Linux takes at most 131,072 bytes as one argument, and sshd passes the command on as one
const MAX_COMMAND_BYTE_COUNT: usize = 128_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A shell script that ships with Folio, and the values it works on
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerCommand {
    script: &'static str,
    argument_list: Vec<Vec<u8>>,
}

impl ServerCommand {
    /// - Starts a command from a script that is fixed when Folio is built
    /// - The script is plain POSIX `sh`, and finds its values in `"$1"`, `"$2"`, and so on
    /// - A script writes a name as `-- "$1"`, so a name that starts with a dash is no option
    ///
    /// # Arguments
    /// - `script`: the text of the script, which can hold no name because it is `'static`
    ///
    /// # Returns
    /// - a command with no value yet
    ///
    /// # Example
    /// - Input: `ServerCommand::new("stat -c %s -- \"$1\"")`
    /// - Output: a command that waits for its file name
    pub fn new(script: &'static str) -> Self {
        Self {
            script,
            argument_list: Vec::new(),
        }
    }

    /// - Adds the next value: a name, a path, or a pattern, whatever bytes it holds
    ///
    /// # Arguments
    /// - `value`: the bytes, which the script gets unchanged
    ///
    /// # Returns
    /// - the command with the value
    ///
    /// # Example
    /// - Input: `.argument("$(reboot)")`
    /// - Output: the script finds the text `$(reboot)` in `"$1"`, and nothing runs
    pub fn argument(mut self, value: impl AsRef<[u8]>) -> Self {
        self.argument_list.push(value.as_ref().to_vec());
        self
    }

    /// - Writes the command as the one line that goes to the login shell
    ///
    /// # Arguments
    /// - `marker`: digits that the server prints before the result
    ///
    /// # Returns
    /// - fixed text, then only digits and spaces
    ///
    /// # Errors
    /// - `Error::BadCommand` for a zero byte in a value, or a line that is too long
    ///
    /// # Example
    /// - Input: the script `ls` and the marker `42`
    /// - Output: `exec /bin/sh -c '…' folio 42 8154163`
    pub(crate) fn encode(&self, marker: &str) -> Result<String, Error> {
        self.write_line(DECODER, Some(marker))
    }

    /// - Writes the command for a session whose output the operator reads, with no marker
    ///
    /// # Returns
    /// - fixed text, then only digits and spaces
    ///
    /// # Errors
    /// - `Error::BadCommand` for a zero byte in a value, or a line that is too long
    ///
    /// # Example
    /// - Input: the script `ls`
    /// - Output: `exec /bin/sh -c '…' folio 8154163`
    pub(crate) fn encode_quiet(&self) -> Result<String, Error> {
        self.write_line(QUIET_DECODER, None)
    }

    /// - Writes the line for either decoder
    ///
    /// # Arguments
    /// - `decoder`: the script that runs on the server
    /// - `marker`: digits that the decoder prints first, or `None` for the quiet one
    ///
    /// # Returns
    /// - fixed text, then only digits and spaces
    ///
    /// # Errors
    /// - `Error::BadCommand` for a zero byte in a value, or a line that is too long
    ///
    /// # Example
    /// - Input: `QUIET_DECODER` and no marker
    /// - Output: `exec /bin/sh -c '…' folio 8154163`
    fn write_line(&self, decoder: &str, marker: Option<&str>) -> Result<String, Error> {
        let mut line = format!("exec /bin/sh -c '{decoder}' folio");
        if let Some(marker) = marker {
            line.push(' ');
            line.push_str(marker);
        }
        let value_iter = std::iter::once(self.script.as_bytes())
            .chain(self.argument_list.iter().map(Vec::as_slice));
        for value in value_iter {
            line.push_str(" 8");
            line.extend(value.iter().map(|byte| format!("{byte:03o}")));
        }
        if self.argument_list.iter().any(|value| value.contains(&0)) {
            Err(Error::BadCommand {
                reason: "a name holds a zero byte",
            })
        } else if line.len() > MAX_COMMAND_BYTE_COUNT {
            Err(Error::BadCommand {
                reason: "it is too long",
            })
        } else {
            Ok(line)
        }
    }
}
