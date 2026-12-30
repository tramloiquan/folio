//! remote_search.rs — the text search and the file list on a server
//! - Both run `find` on the server, and only names and matching lines come back
//! - The answer is read while the script runs, and the script stops when its input closes
//! - Everything a server prints is untrusted: paths are checked, and each record has a limit

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use grep_regex::RegexMatcher;
use ssh_connection::{CommandStream, ServerCommand};
use tokio::sync::mpsc;

use crate::{
    EntryPath, Error, FileList, LineMatch, SearchQuery, TextSearch,
    remote_folder::RemoteFolder,
    server_script::{COMMAND_REFUSED, LIST_SCRIPT, SEARCH_SCRIPT, script_error},
    text_search::{MAX_FILE_COUNT, build_matcher, make_match},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Twice the longest path of Linux
const MAX_PATH_BYTE_COUNT: usize = 8 * 1024;

/// A longer line of a server is cut while it is read, so it cannot fill the memory
const MAX_READ_LINE_BYTE_COUNT: usize = 64 * 1024;

/// All paths of one list together
const MAX_LIST_BYTE_COUNT: usize = 16 * 1024 * 1024;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// The answer of a script, read one record at a time
#[derive(Debug)]
struct RecordReader {
    stream: CommandStream,
    buffer: Vec<u8>,
    start: usize,
}

impl RecordReader {
    /// - Starts a script on the server
    ///
    /// # Arguments
    /// - `folder`: the open folder
    /// - `command`: a script that reads its input, and its values
    ///
    /// # Returns
    /// - the reader of its answer
    ///
    /// # Errors
    /// - `Error::ConnectionLost` without a login
    /// - `Error::ServerRefused` when the server runs no command
    ///
    /// # Example
    /// - Input: the script that lists the folder
    /// - Output: a reader whose records are paths
    async fn open(folder: &RemoteFolder, command: ServerCommand) -> Result<Self, Error> {
        let stream = folder
            .connection
            .open_command(&command)
            .await
            .map_err(|err| Error::from_connection(COMMAND_REFUSED, err))?;
        Ok(Self {
            stream,
            buffer: Vec::new(),
            start: 0,
        })
    }

    /// - Reads up to the next end byte
    /// - A record over the limit keeps its first bytes, and the rest is read and dropped
    ///
    /// # Arguments
    /// - `end_byte`: what ends a record, which is not part of it
    /// - `max_byte_count`: the longest record to keep
    ///
    /// # Returns
    /// - the record and whether it was cut, or `None` when the output ended first
    ///
    /// # Errors
    /// - `Error::ConnectionLost` or `Error::Io` when the stream fails
    ///
    /// # Example
    /// - Input: `./a.md\0` with the end byte `0`
    /// - Output: `./a.md`, not cut
    async fn next_record(
        &mut self,
        end_byte: u8,
        max_byte_count: usize,
    ) -> Result<Option<(Vec<u8>, bool)>, Error> {
        let mut record = Vec::new();
        let mut is_cut = false;
        loop {
            let rest = &self.buffer[self.start..];
            let end = rest.iter().position(|&byte| byte == end_byte);
            let piece = &rest[..end.unwrap_or(rest.len())];
            let kept = piece.len().min(max_byte_count - record.len());
            record.extend_from_slice(&piece[..kept]);
            is_cut |= kept < piece.len();
            if let Some(end) = end {
                self.start += end + 1;
                break Ok(Some((record, is_cut)));
            }
            self.buffer.clear();
            self.start = 0;
            let count = self
                .stream
                .read(&mut self.buffer)
                .await
                .map_err(|err| Error::from_connection(COMMAND_REFUSED, err))?;
            if count == 0 {
                break Ok(None);
            }
        }
    }

    /// - Says why the output ended before the script said it was done
    ///
    /// # Arguments
    /// - `root`: the path of the open folder, for the message
    ///
    /// # Returns
    /// - the error of the exit code, or of the connection
    ///
    /// # Example
    /// - Input: a script that ended with `exit 10`
    /// - Output: `Error::NotFound`
    async fn end_error(self, root: &str) -> Error {
        match self.stream.finish().await {
            Ok(exit_code) => script_error(exit_code, "search", root.to_owned()),
            Err(err) => Error::from_connection(COMMAND_REFUSED, err),
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Turns a path that a script printed into a path of the folder
///
/// # Arguments
/// - `record`: a path such as `./docs/a.md`
///
/// # Returns
/// - the path, or `None` when it is no UTF-8 or could leave the folder
///
/// # Example
/// - Input: `./docs/a.md`, then `./../etc/passwd`
/// - Output: `docs/a.md`, then `None`
fn parse_path(record: &[u8]) -> Option<EntryPath> {
    let text = std::str::from_utf8(record.strip_prefix(b"./")?).ok()?;
    EntryPath::parse(text).ok()
}

//////////////////////////////////////////////////////////////////////
// SEARCH FILES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Passes each found line on, until the script is done or nobody waits any more
/// - Ending drops the reader, which closes the input of the script and so stops the search there
///
/// # Arguments
/// - `reader`: the answer, after its first record
/// - `root`: the path of the open folder
/// - `matcher`: the matcher that marks the places of a match, or `None`
/// - `match_sender`: where the matches go
///
/// # Example
/// - Input: the records `./a.md` and `1:a cat`, then an empty one
/// - Output: one match, and the end of the search
async fn sf_pass_on(
    mut reader: RecordReader,
    root: String,
    matcher: Option<RegexMatcher>,
    match_sender: mpsc::Sender<Result<LineMatch, Error>>,
) {
    let pass_on = async {
        loop {
            let Some((path, _)) = reader.next_record(0, MAX_PATH_BYTE_COUNT).await? else {
                break Err(reader.end_error(&root).await);
            };
            if path.is_empty() {
                break Ok(());
            }
            let Some((line, is_cut)) = reader.next_record(b'\n', MAX_READ_LINE_BYTE_COUNT).await?
            else {
                break Err(reader.end_error(&root).await);
            };
            let mut part_iter = line.splitn(2, |&byte| byte == b':');
            let line_number = part_iter
                .next()
                .and_then(|number| std::str::from_utf8(number).ok()?.parse().ok());
            if let (Some(path), Some(line_number), Some(text)) =
                (parse_path(&path), line_number, part_iter.next())
            {
                let line_match = make_match(path, line_number, text, is_cut, matcher.as_ref());
                if match_sender.send(Ok(line_match)).await.is_err() {
                    break Ok(());
                }
            }
        }
    };
    tokio::select! {
        () = match_sender.closed() => {}
        outcome = pass_on => {
            if let Err(err) = outcome {
                // nobody may be waiting for the reason any more
                let _ = match_sender.send(Err(err)).await;
            }
        }
    }
}

/// - Starts the search on the server, which checks the pattern before the first match
///
/// # Arguments
/// - `folder`: the open folder
/// - `query`: a query that `check_query` accepts
///
/// # Returns
/// - the running search
///
/// # Errors
/// - `Error::BadPattern` when the `grep` of the server does not take the pattern
/// - `Error::NotFound` or `Error::NoPermission` for the folder
/// - `Error::ConnectionLost` without a login, and `Error::ServerRefused` when the server runs no
///   command or has no `find` or `grep`
///
/// # Example
/// - Input: the plain text `cat`
/// - Output: a search that gives each line with `cat`
pub(crate) async fn search_files(
    folder: &RemoteFolder,
    query: &SearchQuery,
) -> Result<TextSearch, Error> {
    // a pattern that only the server understands leaves the places of a match unmarked
    let matcher = build_matcher(query);
    let command = ServerCommand::new(SEARCH_SCRIPT)
        .argument(folder.root_path())
        .argument(if query.is_regex { "regex" } else { "fixed" })
        .argument(if query.is_case_sensitive {
            "match"
        } else {
            "ignore"
        })
        .argument(&query.pattern);
    let mut reader = RecordReader::open(folder, command).await?;
    let root = folder.root_path().to_owned();
    match reader.next_record(0, MAX_PATH_BYTE_COUNT).await? {
        None => Err(reader.end_error(&root).await),
        Some((kind, _)) if kind == b"bad" => {
            Err(matcher.err().unwrap_or_else(|| Error::BadPattern {
                reason: "the grep of the server does not accept it".to_owned(),
            }))
        }
        Some((kind, _)) => {
            let (search, match_sender) = TextSearch::new(kind == b"extended");
            tokio::spawn(sf_pass_on(reader, root, matcher.ok(), match_sender));
            Ok(search)
        }
    }
}

//////////////////////////////////////////////////////////////////////
// LIST FILES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Lists the paths of every file on the server, up to the limits
/// - A caller that stops waiting drops the reader, which stops the script
///
/// # Arguments
/// - `folder`: the open folder
///
/// # Returns
/// - the paths sorted, and whether there are more
///
/// # Errors
/// - `Error::NotFound` or `Error::NoPermission` for the folder
/// - `Error::ConnectionLost` without a login, and `Error::ServerRefused` when the server runs no
///   command or has no `find`
///
/// # Example
/// - Input: a folder with `b.md` and `a/c.md`
/// - Output: `a/c.md`, then `b.md`
pub(crate) async fn list_files(folder: &RemoteFolder) -> Result<FileList, Error> {
    let command = ServerCommand::new(LIST_SCRIPT).argument(folder.root_path());
    let mut reader = RecordReader::open(folder, command).await?;
    let mut path_list = Vec::new();
    let mut byte_count = 0;
    let is_cut = loop {
        let Some((record, _)) = reader.next_record(0, MAX_PATH_BYTE_COUNT).await? else {
            break Err(reader.end_error(folder.root_path()).await);
        };
        if record.is_empty() {
            break Ok(false);
        }
        // names that are left out count too, so a server cannot go on with them without end
        byte_count += record.len();
        if byte_count > MAX_LIST_BYTE_COUNT {
            break Ok(true);
        }
        if let Some(path) = parse_path(&record) {
            if path_list.len() == MAX_FILE_COUNT {
                break Ok(true);
            }
            path_list.push(path);
        }
    }?;
    path_list.sort();
    Ok(FileList { path_list, is_cut })
}
