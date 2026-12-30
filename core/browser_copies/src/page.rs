//! page.rs — builds the finished page: the head of the core, then the body of the front end
//! - The body shows an untrusted file, so nothing in it is trusted
//! - The content policy stands before the body, and no later policy can loosen it
//! - A page for a PDF holds one frame at the PDF and nothing else

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{os::unix::ffi::OsStrExt, path::Path};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// No script and no network address; only the styles, pictures, and fonts inside the file
const CONTENT_POLICY: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; \
                              font-src data:; base-uri 'none'; form-action 'none'";

/// - The one frame may show a file of this computer, and nothing else loads
/// - No script runs, so the page reads and sends nothing
const PDF_POLICY: &str = "default-src 'none'; frame-src file:; style-src 'unsafe-inline'; \
                          base-uri 'none'; form-action 'none'";

/// The tags of a body that a content policy does not fully stop
/// - `meta` can leave the page, `link` can reach a server early, `base` moves every link, and the
///   `srcdoc` of an `iframe` can carry any of them in a spelling this list would not see
const NEUTRALIZED_TAG_LIST: [&str; 4] = ["meta", "link", "base", "iframe"];

/// Keeps the dark page dark before, and without, the styles of the body; print is always light
const DARK_PAGE_STYLE: &str = ":root{color-scheme:dark}html{background:#16171c;color:#dadce3}\
                               body{margin:0}@media print{:root{color-scheme:light}\
                               html{background:#fff;color:#2d303b}}";

/// Puts the light sheet on its dark margin from the first frame; print is always light
const LIGHT_PAGE_STYLE: &str = ":root{color-scheme:dark}html{background:#111216;color:#2d303b}\
                                body{margin:0}@media print{:root{color-scheme:light}\
                                html{background:#fff;color:#2d303b}}";

/// Gives the PDF the whole window, as the viewer of the browser does
const PDF_PAGE_STYLE: &str = ":root{color-scheme:dark}html,body{margin:0;height:100%;\
                              background:#111216}iframe{position:fixed;inset:0;width:100%;\
                              height:100%;border:0}";

//////////////////////////////////////////////////////////////////////
// BUILD PAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Turns the characters that have a meaning in HTML into text
///
/// # Arguments
/// - `text`: a text such as a file name
///
/// # Returns
/// - the text as HTML shows it
///
/// # Example
/// - Input: `a<b>.md`
/// - Output: `a&lt;b&gt;.md`
fn bp_escape_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// - Turns the `<` of each listed tag into text, in any letter case
/// - A browser starts a tag only at `<` followed by its name, then a space, `/`, `>`, or the end
///
/// # Arguments
/// - `body`: the body as the front end gave it
///
/// # Returns
/// - the body with those tags shown as text
///
/// # Example
/// - Input: `<META http-equiv=refresh><p>`
/// - Output: `&lt;META http-equiv=refresh><p>`
fn bp_neutralize_tags(body: &str) -> String {
    let mut part_iter = body.split('<');
    let mut safe_body = part_iter.next().unwrap_or_default().to_owned();
    for part in part_iter {
        let is_listed = NEUTRALIZED_TAG_LIST.iter().any(|tag| {
            let byte_list = part.as_bytes();
            byte_list
                .get(..tag.len())
                .is_some_and(|name| name.eq_ignore_ascii_case(tag.as_bytes()))
                && byte_list
                    .get(tag.len())
                    .is_none_or(|next| next.is_ascii_whitespace() || matches!(next, b'/' | b'>'))
        });
        safe_body.push_str(if is_listed { "&lt;" } else { "<" });
        safe_body.push_str(part);
    }
    safe_body
}

/// - Joins the head, with its content policy, the title, and the style of the page mode, and the
///   body into one page
///
/// # Arguments
/// - `title`: the name the browser tab shows
/// - `body`: the content of the page, with its own styles, fonts, and pictures
/// - `page_light`: the body is the light page, so the head sets the light background
///
/// # Returns
/// - the whole page
///
/// # Example
/// - Input: `notes.md`, `<h1>Notes</h1>`, and `false`
/// - Output: a page whose head holds the policy and the dark style, and whose body holds the heading
pub(crate) fn build_page(title: &str, body: &str, page_light: bool) -> String {
    let safe_title = bp_escape_text(title);
    let safe_body = bp_neutralize_tags(body);
    let page_style = if page_light {
        LIGHT_PAGE_STYLE
    } else {
        DARK_PAGE_STYLE
    };
    let page = format!(
        "<!DOCTYPE html>\n<html>\n<head>\n\
         <meta charset=\"utf-8\">\n\
         <meta http-equiv=\"Content-Security-Policy\" content=\"{CONTENT_POLICY}\">\n\
         <meta http-equiv=\"x-dns-prefetch-control\" content=\"off\">\n\
         <meta name=\"referrer\" content=\"no-referrer\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <title>{safe_title}</title>\n\
         <style>{page_style}</style>\n\
         </head>\n<body>\n{safe_body}\n</body>\n</html>\n"
    );
    page
}

//////////////////////////////////////////////////////////////////////
// BUILD PDF PAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes a path as a `file:` address
/// - Every byte but letters, digits, and `-._~/` becomes `%` and two digits, so a name holds
///   nothing that could end the address or the attribute that carries it
///
/// # Arguments
/// - `pdf_path`: the absolute path of the PDF
///
/// # Returns
/// - the address
///
/// # Example
/// - Input: `/home/a/My "doc".pdf`
/// - Output: `file:///home/a/My%20%22doc%22.pdf`
fn bpp_file_address(pdf_path: &Path) -> String {
    let mut address = String::from("file://");
    for byte in pdf_path.as_os_str().as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/') {
            address.push(char::from(*byte));
        } else {
            address.push_str(&format!("%{byte:02X}"));
        }
    }
    address
}

/// - Builds the page that frames the PDF at the path
/// - The browser opens this page, and shows the PDF with its own viewer inside the frame
///
/// # Arguments
/// - `title`: the name the browser tab shows
/// - `pdf_path`: the absolute path of the PDF, or of its copy
///
/// # Returns
/// - the whole page
///
/// # Example
/// - Input: `a.pdf` and `/home/a/a.pdf`
/// - Output: a page with one frame at `file:///home/a/a.pdf`
pub(crate) fn build_pdf_page(title: &str, pdf_path: &Path) -> String {
    let safe_title = bp_escape_text(title);
    let address = bpp_file_address(pdf_path);
    format!(
        "<!DOCTYPE html>\n<html>\n<head>\n\
         <meta charset=\"utf-8\">\n\
         <meta http-equiv=\"Content-Security-Policy\" content=\"{PDF_POLICY}\">\n\
         <meta name=\"referrer\" content=\"no-referrer\">\n\
         <title>{safe_title}</title>\n\
         <style>{PDF_PAGE_STYLE}</style>\n\
         </head>\n<body>\n<iframe src=\"{address}\"></iframe>\n</body>\n</html>\n"
    )
}
