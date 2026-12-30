//! entry_path.rs — a checked path inside the open folder
//! - Every call of the crate takes this type, so no path can climb out of the folder by its text

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::fmt::{self, Display, Formatter};

use crate::Error;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// A path inside the open folder, with `/` between its names; the empty path is the folder itself
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct EntryPath(String);

impl EntryPath {
    /// - Checks a path that came from outside, such as from the window page
    ///
    /// # Arguments
    /// - `text`: names with one `/` between them, or an empty text for the folder itself
    ///
    /// # Returns
    /// - the checked path
    ///
    /// # Errors
    /// - `Error::BadPath` for a leading, trailing, or double `/`, for `.` and `..`, and for a zero byte
    ///
    /// # Example
    /// - Input: `parse("docs/a.md")`, then `parse("../a.md")`
    /// - Output: the path `docs/a.md`, then `Error::BadPath`
    pub fn parse(text: &str) -> Result<Self, Error> {
        if text.is_empty() {
            Ok(Self::default())
        } else {
            text.split('/')
                .try_fold(Self::default(), |path, name| path.join(name))
                .map_err(|_| Error::BadPath {
                    path: text.to_owned(),
                })
        }
    }

    /// - Adds one name, and refuses a name that could mean another place
    ///
    /// # Arguments
    /// - `name`: the name of an entry in this folder
    ///
    /// # Returns
    /// - the path of that entry
    ///
    /// # Errors
    /// - `Error::BadPath` when the name is empty, `.`, or `..`, or holds `/` or a zero byte
    ///
    /// # Example
    /// - Input: `join("a.md")` on `docs`
    /// - Output: the path `docs/a.md`
    pub fn join(&self, name: &str) -> Result<Self, Error> {
        if matches!(name, "" | "." | "..") || name.contains(['/', '\0']) {
            Err(Error::BadPath {
                path: name.to_owned(),
            })
        } else if self.0.is_empty() {
            Ok(Self(name.to_owned()))
        } else {
            Ok(Self(format!("{}/{name}", self.0)))
        }
    }

    /// - Finds what a link inside this file means
    /// - A link that starts with `/` is read from the top of the open folder
    ///
    /// # Arguments
    /// - `link`: the link as written in the file, with its percent signs decoded
    ///
    /// # Returns
    /// - the path the link names, which may not exist
    ///
    /// # Errors
    /// - `Error::OutsideFolder` when the link climbs out of the folder
    /// - `Error::BadPath` when it holds a zero byte
    ///
    /// # Example
    /// - Input: `resolve_link("../img/a.png")` on `docs/notes.md`
    /// - Output: the path `img/a.png`
    pub fn resolve_link(&self, link: &str) -> Result<Self, Error> {
        let mut name_list: Vec<&str> = if link.starts_with('/') {
            Vec::new()
        } else {
            self.0.split('/').collect()
        };
        // The last name is the file itself, and the link starts from its folder
        name_list.pop();
        for name in link.split('/') {
            match name {
                "" | "." => {}
                ".." => {
                    name_list.pop().ok_or_else(|| Error::OutsideFolder {
                        path: link.to_owned(),
                    })?;
                }
                _ => name_list.push(name),
            }
        }
        name_list
            .into_iter()
            .try_fold(Self::default(), |path, name| path.join(name))
    }

    /// - Gives the path as text
    ///
    /// # Returns
    /// - the names with `/` between them
    ///
    /// # Example
    /// - Input: the path of `a.md` in `docs`
    /// - Output: `docs/a.md`
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// - Gives the folder that holds this entry
    ///
    /// # Returns
    /// - the folder, or `None` for the open folder itself
    ///
    /// # Example
    /// - Input: `docs/a.md`
    /// - Output: `Some(docs)`
    pub fn parent(&self) -> Option<EntryPath> {
        (!self.0.is_empty()).then(|| {
            Self(
                self.0
                    .rsplit_once('/')
                    .map_or_else(String::new, |(parent, _)| parent.to_owned()),
            )
        })
    }

    /// - Gives the last name of the path
    ///
    /// # Returns
    /// - the name, or `None` for the open folder itself
    ///
    /// # Example
    /// - Input: `docs/a.md`
    /// - Output: `Some("a.md")`
    pub fn name(&self) -> Option<&str> {
        (!self.0.is_empty()).then(|| self.0.rsplit('/').next().unwrap_or_default())
    }

    /// - Tells whether this path is the folder or lies below it
    ///
    /// # Arguments
    /// - `folder`: the folder to look in
    ///
    /// # Returns
    /// - whether the folder is this path or one of its parents
    ///
    /// # Example
    /// - Input: `docs/a/b.md` and the folder `docs`
    /// - Output: `true`, and `false` for the folder `doc`
    pub fn is_inside(&self, folder: &EntryPath) -> bool {
        folder.0.is_empty()
            || self.0 == folder.0
            || self
                .0
                .strip_prefix(&folder.0)
                .is_some_and(|rest| rest.starts_with('/'))
    }
}

impl Display for EntryPath {
    /// - Writes the path as text, for messages and logs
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
    /// - Input: the path of the folder itself
    /// - Output: `the open folder`
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        formatter.write_str(if self.0.is_empty() {
            "the open folder"
        } else {
            &self.0
        })
    }
}
