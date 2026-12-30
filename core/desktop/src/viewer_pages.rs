//! viewer_pages.rs — serves each viewer frame from an origin of its own
//! - A viewer draws a file that may be hostile, so its page gets no network and little else

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use tauri::{
    AppHandle, Url,
    http::{
        HeaderValue, Request, Response, StatusCode,
        header::{CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS},
    },
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// The scheme of every viewer frame, which the content policy in `tauri.conf.json` names too
pub(crate) const VIEWER_SCHEME: &str = "folio-viewer";

/// Each viewer with its page; a viewer is a host of its own, and so an origin of its own
const VIEWER_LIST: [(&str, &str); 4] = [
    ("markdown", "/markdown_frame.html"),
    ("pdf", "/pdf_frame.html"),
    ("notebook", "/notebook_frame.html"),
    ("contents", "/contents_frame.html"),
];

/// The only files beside its page that a frame gets
const ASSET_PREFIX: &str = "/assets/";

/// What a frame may load: its own scripts and fonts, styles, and pictures it was handed
/// - Diagrams and formulas carry styles inside the page
/// - The sandbox keeps a frame from moving the window page and from opening a window
const VIEWER_POLICY: &str = "default-src 'none'; script-src 'self'; \
    style-src 'self' 'unsafe-inline'; font-src 'self'; img-src blob: data:; base-uri 'none'; \
    form-action 'none'; frame-ancestors tauri://localhost; \
    sandbox allow-scripts allow-same-origin";

//////////////////////////////////////////////////////////////////////
// IS VIEWER ADDRESS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells whether an address belongs to a viewer frame
///
/// # Arguments
/// - `address`: the address of a page
///
/// # Returns
/// - whether a viewer of the list has it
///
/// # Example
/// - Input: `folio-viewer://markdown/`
/// - Output: `true`
pub(crate) fn is_viewer_address(address: &Url) -> bool {
    address.scheme() == VIEWER_SCHEME
        && VIEWER_LIST
            .iter()
            .any(|(viewer, _)| address.host_str() == Some(viewer))
}

//////////////////////////////////////////////////////////////////////
// ANSWER VIEWER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Answers one request of a viewer frame, with its content policy in every case
///
/// # Arguments
/// - `app`: the program, which holds the built pages
/// - `request`: the request of the web view
///
/// # Returns
/// - the file, or an empty answer with the status 404
///
/// # Example
/// - Input: a request for `folio-viewer://markdown/index.html`
/// - Output: 404, since the window page is not a file of a viewer
pub(crate) fn answer_viewer(app: &AppHandle, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = request.uri().path();
    let file_path = VIEWER_LIST
        .iter()
        .find(|(viewer, _)| request.uri().host() == Some(viewer))
        .and_then(|(_, page)| match path {
            "" | "/" => Some(*page),
            _ => path.starts_with(ASSET_PREFIX).then_some(path),
        });
    // Tauri gives the window page for a file it does not have, so the list is asked first
    let asset = file_path
        .filter(|path| app.asset_resolver().iter().any(|(name, _)| name == *path))
        .and_then(|path| app.asset_resolver().get(path.to_owned()));
    let (status, media_type, content) = match asset {
        Some(asset) => (StatusCode::OK, asset.mime_type, asset.bytes),
        None => (StatusCode::NOT_FOUND, "text/plain".to_owned(), Vec::new()),
    };
    let mut response = Response::new(content);
    *response.status_mut() = status;
    let header_map = response.headers_mut();
    if let Ok(media_type) = HeaderValue::from_str(&media_type) {
        header_map.insert(CONTENT_TYPE, media_type);
    }
    header_map.insert(
        CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(VIEWER_POLICY),
    );
    header_map.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}
