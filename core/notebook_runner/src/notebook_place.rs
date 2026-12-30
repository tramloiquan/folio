//! notebook_place.rs — where a notebook sits, and the folders a search looks in
//! - A place holds plain paths, so the crate knows nothing of how a folder was opened

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use ssh_connection::SshConnection;

use crate::Error;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Where one notebook sits: the opened folder, the notebook inside it, and the login for a remote
/// folder
#[derive(Debug, Clone)]
pub struct NotebookPlace {
    /// Full path of the opened folder on its own machine
    pub root_path: String,
    /// Path of the notebook inside the opened folder, with `/`
    pub notebook_path: String,
    /// The window's connection for a remote folder; none for this computer
    pub connection: Option<SshConnection>,
}

impl NotebookPlace {
    /// - Names the machine that holds the notebook
    ///
    /// # Returns
    /// - the server of the connection, or this computer
    ///
    /// # Example
    /// - Input: a place with a connection to `web-01`
    /// - Output: `Machine::Server { host: "web-01" }`
    pub(crate) fn machine(&self) -> Machine {
        match &self.connection {
            Some(connection) => Machine::Server {
                host: connection.address().host().to_owned(),
            },
            None => Machine::ThisComputer,
        }
    }

    /// - Gives the full path of a folder that a search named
    ///
    /// # Arguments
    /// - `folder`: the folder relative to the opened folder; empty for the opened folder itself
    ///
    /// # Returns
    /// - the full path on the machine of the notebook
    ///
    /// # Example
    /// - Input: `notebooks` in the opened folder `/srv/research`
    /// - Output: `/srv/research/notebooks`
    pub(crate) fn full_folder(&self, folder: &str) -> String {
        let root_path = self.root_path.trim_end_matches('/');
        if !folder.is_empty() {
            format!("{root_path}/{folder}")
        } else if root_path.is_empty() {
            "/".to_owned()
        } else {
            root_path.to_owned()
        }
    }
}

/// The machine that holds a notebook, which the messages of the tab name
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Machine {
    ThisComputer,
    Server { host: String },
}

//////////////////////////////////////////////////////////////////////
// LIST SEARCH FOLDERS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Lists the folders from the notebook's folder up to the opened folder, nearest first
/// - Nothing above the opened folder is ever looked at
///
/// # Arguments
/// - `notebook_path`: the notebook inside the opened folder
///
/// # Returns
/// - each folder relative to the opened folder; the last one is empty, the opened folder itself
///
/// # Errors
/// - `Error::BadPath` for a path that is empty, absolute, or holds `.` or `..` as a name
///
/// # Example
/// - Input: `notebooks/daily/prices.ipynb`
/// - Output: `["notebooks/daily", "notebooks", ""]`
pub(crate) fn list_search_folders(notebook_path: &str) -> Result<Vec<String>, Error> {
    let name_list: Vec<&str> = notebook_path.split('/').collect();
    if name_list
        .iter()
        .any(|name| matches!(*name, "" | "." | ".."))
    {
        Err(Error::BadPath {
            notebook_path: notebook_path.to_owned(),
        })
    } else {
        Ok((0..name_list.len())
            .rev()
            .map(|count| name_list[..count].join("/"))
            .collect())
    }
}
