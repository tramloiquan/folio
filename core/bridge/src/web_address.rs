//! web_address.rs — which addresses may leave Folio
//! - An address comes from an opened file, so it is untrusted until it passed here

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use url::Url;

use crate::call_error::CallError;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The kinds of web address of the threat model
const WEB_SCHEME_LIST: [&str; 2] = ["http", "https"];

/// The kind of mail address of the threat model
const MAIL_SCHEME: &str = "mailto";

/// Fields a mail address may fill; some mail programs attach a local file that another field names
const MAIL_FIELD_LIST: [&str; 5] = ["to", "cc", "bcc", "subject", "body"];

//////////////////////////////////////////////////////////////////////
// CHECK ADDRESS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Lets a web or mail address through and refuses every other one, such as a file or a program
///
/// # Arguments
/// - `address`: the target of a link
///
/// # Returns
/// - the address as the system gets it, which always starts with its kind and never with a dash
///
/// # Errors
/// - `CallError::AddressRefused` for any other text
///
/// # Example
/// - Input: `HTTPS://example.com`, then `file:///etc/passwd`
/// - Output: `https://example.com/`, then `CallError::AddressRefused`
pub(crate) fn check_address(address: &str) -> Result<Url, CallError> {
    Url::parse(address)
        .ok()
        .filter(|url| {
            WEB_SCHEME_LIST.contains(&url.scheme())
                || (url.scheme() == MAIL_SCHEME
                    && url
                        .query_pairs()
                        .all(|(field, _)| MAIL_FIELD_LIST.contains(&field.to_lowercase().as_str())))
        })
        .ok_or(CallError::AddressRefused)
}
