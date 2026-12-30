//! packet.rs — the byte format of every call and every answer
//! - 4 bytes with the length of the head, lowest byte first, then the head as JSON, then the payload
//! - The payload stays raw, so a large text is never written as JSON

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::fmt::{self, Debug, Formatter};

use serde::{Serialize, de::DeserializeOwned};
use zeroize::Zeroizing;

use ssh_connection::Secret;

use crate::call_error::CallError;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Size of the number that starts a packet
const LENGTH_BYTE_COUNT: usize = size_of::<u32>();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// What a packet carries beside its head
pub(crate) trait Payload: Sized {
    /// The name of the kind in the generated types
    const KIND: &'static str;

    /// - Reads the payload of a call
    ///
    /// # Arguments
    /// - `bytes`: everything after the head
    ///
    /// # Returns
    /// - the payload
    ///
    /// # Errors
    /// - `CallError::BadCall` when the bytes are of another kind
    ///
    /// # Example
    /// - Input: the bytes `hi`, for a `String`
    /// - Output: the text `hi`
    fn from_bytes(bytes: &[u8]) -> Result<Self, CallError>;

    /// - Gives the payload of an answer
    ///
    /// # Returns
    /// - the bytes that follow the head
    ///
    /// # Example
    /// - Input: the text `hi`
    /// - Output: its two bytes
    fn as_bytes(&self) -> &[u8];
}

impl Payload for () {
    const KIND: &'static str = "none";

    fn from_bytes(bytes: &[u8]) -> Result<Self, CallError> {
        if bytes.is_empty() {
            Ok(())
        } else {
            Err(CallError::bad_call("this request takes no payload"))
        }
    }

    fn as_bytes(&self) -> &[u8] {
        &[]
    }
}

impl Payload for String {
    const KIND: &'static str = "text";

    fn from_bytes(bytes: &[u8]) -> Result<Self, CallError> {
        str::from_utf8(bytes)
            .map(str::to_owned)
            .map_err(|_| CallError::bad_call("the text is not UTF-8"))
    }

    fn as_bytes(&self) -> &[u8] {
        str::as_bytes(self)
    }
}

/// A password or passphrase that the page sends once; its one copy is overwritten when dropped
pub(crate) struct SecretText(Zeroizing<String>);

impl SecretText {
    /// - Hands the text over to the login, without a copy
    ///
    /// # Returns
    /// - the secret, which overwrites the text when the password helper has it
    ///
    /// # Errors
    /// - `CallError::BadSecret` for a text with a line break, or one longer than the SSH program
    ///   reads; the text is overwritten all the same
    ///
    /// # Example
    /// - Input: the text `hunter2`
    /// - Output: a `Secret` that prints as a fixed mark
    pub(crate) fn into_secret(mut self) -> Result<Secret, CallError> {
        Ok(Secret::new(std::mem::take(&mut *self.0))?)
    }
}

impl Debug for SecretText {
    /// - Writes the name of the type only, so no log line can hold the text
    ///
    /// # Arguments
    /// - `formatter`: where the text goes
    ///
    /// # Returns
    /// - whether the text was written
    ///
    /// # Errors
    /// - the error of the formatter
    ///
    /// # Example
    /// - Input: any secret text
    /// - Output: `SecretText(..)`
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter.write_str("SecretText(..)")
    }
}

impl Payload for SecretText {
    const KIND: &'static str = "secret";

    fn from_bytes(bytes: &[u8]) -> Result<Self, CallError> {
        let text =
            str::from_utf8(bytes).map_err(|_| CallError::bad_call("the text is not UTF-8"))?;
        // The exact room is taken first, so the text is never moved and left behind unerased
        let mut secret = Zeroizing::new(String::with_capacity(text.len()));
        secret.push_str(text);
        Ok(Self(secret))
    }

    fn as_bytes(&self) -> &[u8] {
        // No answer carries a secret, so none is ever handed back
        &[]
    }
}

impl Payload for Vec<u8> {
    const KIND: &'static str = "bytes";

    fn from_bytes(bytes: &[u8]) -> Result<Self, CallError> {
        Ok(bytes.to_owned())
    }

    fn as_bytes(&self) -> &[u8] {
        self
    }
}

//////////////////////////////////////////////////////////////////////
// DECODE PACKET FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Takes the packet of a call apart
///
/// # Arguments
/// - `packet`: the bytes that the page sent
///
/// # Returns
/// - the arguments and the payload
///
/// # Errors
/// - `CallError::BadCall` when the packet is cut, or does not hold what the request takes
///
/// # Example
/// - Input: `[4, 0, 0, 0]`, then `null`, then `hi`
/// - Output: `((), "hi")`
pub(crate) fn decode_packet<Head: DeserializeOwned, Body: Payload>(
    packet: &[u8],
) -> Result<(Head, Body), CallError> {
    let cut = || CallError::bad_call("the packet is cut");
    let (length, rest) = packet
        .split_first_chunk::<LENGTH_BYTE_COUNT>()
        .ok_or_else(cut)?;
    let head_length = usize::try_from(u32::from_le_bytes(*length)).map_err(|_| cut())?;
    let (head, payload) = rest.split_at_checked(head_length).ok_or_else(cut)?;
    let head = serde_json::from_slice(head)
        .map_err(|_| CallError::bad_call("the arguments do not fit the request"))?;
    Ok((head, Body::from_bytes(payload)?))
}

//////////////////////////////////////////////////////////////////////
// ENCODE PACKET FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Puts the packet of an answer together
///
/// # Arguments
/// - `head`: the answer
/// - `payload`: what follows it
///
/// # Returns
/// - the bytes for the page
///
/// # Errors
/// - `CallError::BadCall` when the head cannot be written as JSON, or is over 4 GiB
///
/// # Example
/// - Input: `()` and the text `hi`
/// - Output: `[4, 0, 0, 0]`, then `null`, then `hi`
pub(crate) fn encode_packet<Head: Serialize, Body: Payload>(
    head: &Head,
    payload: &Body,
) -> Result<Vec<u8>, CallError> {
    let unfit = |_| CallError::bad_call("the answer does not fit a packet");
    let head = serde_json::to_vec(head).map_err(|_| unfit(()))?;
    let length = u32::try_from(head.len()).map_err(|_| unfit(()))?;
    Ok([&length.to_le_bytes(), head.as_slice(), payload.as_bytes()].concat())
}
