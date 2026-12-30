//! browser_copies — hands a finished page or a PDF to the web browser

mod browser_copies;
mod error;
mod opener;
mod page;
mod pdf_copy;

pub use browser_copies::{
    BrowserCopies, COPIES_FOLDER_VAR, MAX_PAGE_BYTE_COUNT, MAX_PDF_BYTE_COUNT,
};
pub use error::Error;
pub use opener::Opener;
pub use pdf_copy::HomeRule;
