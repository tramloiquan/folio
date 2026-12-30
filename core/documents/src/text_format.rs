//! text_format.rs — turns the bytes of a file into text and back
//! - What the editor does not change comes back as the same bytes

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use serde::{Deserialize, Serialize};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The mark some programs put before a UTF-8 text
const BYTE_ORDER_MARK: &[u8] = b"\xEF\xBB\xBF";

/// git looks this far to tell a text from other content
const ZERO_BYTE_SEARCH_COUNT: usize = 8_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// How the lines of a file end
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum LineEnding {
    /// The text goes both ways unchanged
    AsTyped,
    /// Every line ends in `\r\n`, which the editor sees as `\n`
    CrLf,
}

/// What the bytes of a file have beyond its text
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct TextFormat {
    pub(crate) has_byte_order_mark: bool,
    pub(crate) line_ending: LineEnding,
}

/// The text of a file, and what turns it back into the same bytes
#[derive(Debug)]
pub(crate) struct DecodedText {
    pub(crate) text: String,
    pub(crate) format: TextFormat,
    pub(crate) is_utf8: bool,
}

//////////////////////////////////////////////////////////////////////
// IS TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells a text from other content, such as a picture or a program
///
/// # Arguments
/// - `content`: the bytes of the file
///
/// # Returns
/// - whether the first 8,000 bytes hold no zero byte
///
/// # Example
/// - Input: the bytes of a PNG picture
/// - Output: `false`
pub(crate) fn is_text(content: &[u8]) -> bool {
    !content.iter().take(ZERO_BYTE_SEARCH_COUNT).any(|&b| b == 0)
}

//////////////////////////////////////////////////////////////////////
// CUT START FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Takes the unfinished end off the first part of a larger file
/// - Ends before the last line break, or between two characters when there is none
///
/// # Arguments
/// - `head`: the first bytes of the file
///
/// # Returns
/// - the part that holds whole lines
///
/// # Example
/// - Input: `a\r\nb\r\nhal`
/// - Output: `a\r\nb`
pub(crate) fn cut_start(head: &[u8]) -> &[u8] {
    match head.iter().rposition(|&b| b == b'\n') {
        Some(end) => {
            let line_list = &head[..end];
            line_list.strip_suffix(b"\r").unwrap_or(line_list)
        }
        None => match std::str::from_utf8(head) {
            // only the last character is incomplete; another fault stays as it is
            Err(err) if err.error_len().is_none() => &head[..err.valid_up_to()],
            _ => head,
        },
    }
}

//////////////////////////////////////////////////////////////////////
// DECODE TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells how the lines of a content end
/// - A `\r` outside a `\r\n` would get lost on the way back, so such a content stays as it is
///
/// # Arguments
/// - `content`: the bytes of the file
/// - `fallback`: the answer for a content with no line break
///
/// # Returns
/// - `CrLf` when every `\r` and every `\n` is part of a `\r\n`
///
/// # Example
/// - Input: `a\r\nb\n`
/// - Output: `LineEnding::AsTyped`
fn dt_find_line_ending(content: &[u8], fallback: LineEnding) -> LineEnding {
    let (mut pair_count, mut single_count, mut previous) = (0_usize, 0_usize, 0_u8);
    for &byte in content {
        match (previous, byte) {
            (b'\r', b'\n') => pair_count += 1,
            (b'\r', _) | (_, b'\n') => single_count += 1,
            _ => {}
        }
        previous = byte;
    }
    if previous == b'\r' {
        single_count += 1;
    }
    match (pair_count, single_count) {
        (0, 0) => fallback,
        (_, 0) => LineEnding::CrLf,
        _ => LineEnding::AsTyped,
    }
}

/// - Turns the bytes of a file into the text the editor shows
/// - Takes the byte-order mark off, and gives lines that end in `\r\n` a plain `\n`
///
/// # Arguments
/// - `content`: the bytes of the file
/// - `fallback`: how lines end when the content has no line break
///
/// # Returns
/// - the text and its format; bytes that are not UTF-8 show as replacement characters
///
/// # Example
/// - Input: `a\r\nb\r\n`
/// - Output: the text `a\nb\n` with `LineEnding::CrLf`
pub(crate) fn decode_text(content: &[u8], fallback: LineEnding) -> DecodedText {
    let body = content.strip_prefix(BYTE_ORDER_MARK).unwrap_or(content);
    let format = TextFormat {
        has_byte_order_mark: body.len() < content.len(),
        line_ending: dt_find_line_ending(body, fallback),
    };
    let decoded = std::str::from_utf8(body);
    let is_utf8 = decoded.is_ok();
    let text = decoded.map_or_else(
        |_| String::from_utf8_lossy(body).into_owned(),
        str::to_owned,
    );
    DecodedText {
        text: match format.line_ending {
            LineEnding::AsTyped => text,
            LineEnding::CrLf => text.replace("\r\n", "\n"),
        },
        format,
        is_utf8,
    }
}

//////////////////////////////////////////////////////////////////////
// ENCODE TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Turns the editor's text back into the bytes of the file
///
/// # Arguments
/// - `text`: the text, with `\n` between its lines
/// - `format`: what the file had when it was opened
///
/// # Returns
/// - the bytes
///
/// # Example
/// - Input: `a\nb\n`, for a file with `LineEnding::CrLf`
/// - Output: `a\r\nb\r\n`
pub(crate) fn encode_text(text: String, format: TextFormat) -> Vec<u8> {
    let body = match format.line_ending {
        LineEnding::AsTyped => text,
        // A pasted text can already hold `\r\n`, which must not become `\r\r\n`
        LineEnding::CrLf => text.replace("\r\n", "\n").replace('\n', "\r\n"),
    }
    .into_bytes();
    if format.has_byte_order_mark {
        [BYTE_ORDER_MARK, &body].concat()
    } else {
        body
    }
}
