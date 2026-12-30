//! image_type.rs — recognizes a picture by its content
//! - The file name plays no part, so a private file named `a.png` is still refused

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The kinds of picture Folio shows
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageType {
    Png,
    Jpeg,
    Gif,
    Webp,
    Avif,
    Svg,
}

impl ImageType {
    /// - Gives the media type that a web page needs
    ///
    /// # Returns
    /// - the media type
    ///
    /// # Example
    /// - Input: `ImageType::Svg`
    /// - Output: `image/svg+xml`
    pub fn media_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Gif => "image/gif",
            Self::Webp => "image/webp",
            Self::Avif => "image/avif",
            Self::Svg => "image/svg+xml",
        }
    }
}

//////////////////////////////////////////////////////////////////////
// DETECT IMAGE TYPE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether the first element of a text is `svg`
/// - Skips the XML declaration, comments, and a document type before it
///
/// # Arguments
/// - `content`: the whole file
///
/// # Returns
/// - whether it is an SVG picture in UTF-8
///
/// # Example
/// - Input: `<!-- a drawing --><svg width="1"/>`
/// - Output: `true`
fn dit_is_svg(content: &[u8]) -> bool {
    let text = std::str::from_utf8(content).unwrap_or_default();
    let mut rest = text.trim_start_matches('\u{feff}').trim_start();
    loop {
        let end_mark = if rest.starts_with("<?") {
            "?>"
        } else if rest.starts_with("<!--") {
            "-->"
        } else if rest.starts_with("<!DOCTYPE") {
            // A document type with rules of its own ends after their closing bracket
            let is_long = rest
                .find('[')
                .is_some_and(|start| rest.find('>').is_some_and(|end| start < end));
            if is_long { "]>" } else { ">" }
        } else {
            break;
        };
        rest = rest
            .split_once(end_mark)
            .map_or("", |(_, after)| after.trim_start());
    }
    rest.strip_prefix("<svg")
        .is_some_and(|after| after.starts_with([' ', '\t', '\r', '\n', '>', '/']))
}

/// - Recognizes a picture by its first bytes
///
/// # Arguments
/// - `content`: the whole file
///
/// # Returns
/// - the kind of picture, or `None` for any other file
///
/// # Example
/// - Input: a file that starts with `GIF89a`
/// - Output: `Some(ImageType::Gif)`
pub(crate) fn detect_image_type(content: &[u8]) -> Option<ImageType> {
    match content {
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => Some(ImageType::Png),
        [0xff, 0xd8, 0xff, ..] => Some(ImageType::Jpeg),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some(ImageType::Gif),
        [
            b'R',
            b'I',
            b'F',
            b'F',
            _,
            _,
            _,
            _,
            b'W',
            b'E',
            b'B',
            b'P',
            ..,
        ] => Some(ImageType::Webp),
        [
            _,
            _,
            _,
            _,
            b'f',
            b't',
            b'y',
            b'p',
            b'a',
            b'v',
            b'i',
            b'f' | b's',
            ..,
        ] => Some(ImageType::Avif),
        _ => dit_is_svg(content).then_some(ImageType::Svg),
    }
}
