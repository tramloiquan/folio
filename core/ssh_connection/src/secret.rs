//! secret.rs — a password or passphrase on its way to the SSH program
//! - It overwrites its memory when it is dropped, and it can be neither copied nor printed

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::fmt::{self, Debug, Formatter};

use zeroize::Zeroizing;

use crate::Error;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The SSH program reads at most 1,023 bytes of an answer, and drops the rest without a word
pub(crate) const MAX_SECRET_BYTE_COUNT: usize = 1_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A password or passphrase, overwritten in memory as soon as it is dropped
pub struct Secret(Zeroizing<String>);

impl Secret {
    /// - Takes over what the operator typed, without a copy
    /// - An empty text is allowed: as a passphrase it skips the key
    ///
    /// # Arguments
    /// - `text`: the typed text, which is overwritten also when it is refused
    ///
    /// # Returns
    /// - the secret
    ///
    /// # Errors
    /// - `Error::BadSecret` for a line break, a zero byte, or more than 1,000 bytes, because the
    ///   SSH program would use only a part of it
    ///
    /// # Example
    /// - Input: `Secret::new("a b".to_owned())`
    /// - Output: a secret that prints as `Secret(***)`
    pub fn new(text: String) -> Result<Self, Error> {
        let text = Zeroizing::new(text);
        if text.len() > MAX_SECRET_BYTE_COUNT || text.contains(['\n', '\r', '\0']) {
            Err(Error::BadSecret {
                max_byte_count: MAX_SECRET_BYTE_COUNT,
            })
        } else {
            Ok(Self(text))
        }
    }

    /// - Lends the bytes for the one write to the password helper
    ///
    /// # Returns
    /// - the bytes of the text
    ///
    /// # Example
    /// - Input: a secret made of `ab`
    /// - Output: `[97, 98]`
    pub(crate) fn as_bytes(&self) -> &[u8] {
        self.0.as_bytes()
    }
}

impl Debug for Secret {
    /// - Prints a fixed mark, so a log line or an error can never show the text
    ///
    /// # Arguments
    /// - `formatter`: where the text goes
    ///
    /// # Returns
    /// - whether the text could be written
    ///
    /// # Example
    /// - Input: any secret
    /// - Output: `Secret(***)`
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter.write_str("Secret(***)")
    }
}
