//! environment_search.rs — the uv environments of a notebook, nearest first
//! - Reads files only, and starts no Python: the name and version come from `pyvenv.cfg`
//! - On a server the whole search is one command, so it costs one round trip

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    io::Read,
    path::{Path, PathBuf},
};

use ssh_connection::{ServerCommand, SshConnection};

use crate::{
    Error, Machine, NotebookPlace,
    notebook_place::list_search_folders,
    uv_finder::{LocalUv, is_program},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// - Prints what each folder holds, by its number, so no name comes back to be read
/// - `env` or `broken`, `ipykernel`, `project`, and `cfg` with a line of `pyvenv.cfg`; last, where
///   uv is
const SEARCH_SCRIPT: &str = r#"export LC_ALL=C
n=0
for f; do
  v=$f/.venv
  if [ -f "$v/pyvenv.cfg" ] || [ -e "$v/bin/python" ] || [ -L "$v/bin/python" ]; then
    if [ -f "$v/bin/python" ] && [ -x "$v/bin/python" ]; then echo "env $n"; else echo "broken $n"; fi
    for p in "$v"/lib/python*/site-packages/ipykernel/__init__.py; do
      if [ -f "$p" ]; then echo "ipykernel $n"; fi
    done
    if [ -f "$v/pyvenv.cfg" ]; then
      head -c 16384 -- "$v/pyvenv.cfg" | grep -aE '^(prompt|version_info|version) *=' |
        while IFS= read -r l; do printf 'cfg %s %s\n' "$n" "$l"; done
    fi
  fi
  if [ -f "$f/pyproject.toml" ] || [ -f "$f/uv.lock" ]; then echo "project $n"; fi
  n=$((n + 1))
done
u=$(command -v uv)
for d in "$HOME/.local/bin" "$HOME/.cargo/bin" /opt/homebrew/bin /usr/local/bin; do
  case $u in /*) break ;; esac
  if [ -f "$d/uv" ] && [ -x "$d/uv" ]; then u=$d/uv; fi
done
case $u in /*) printf 'uv=%s\n' "$u" ;; *) echo 'uv=none' ;; esac
"#;

/// The answer about a deep folder with several environments is a few hundred bytes
const MAX_SEARCH_ANSWER_BYTE_COUNT: usize = 64 * 1024;

/// A `pyvenv.cfg` holds a few lines; a larger one is read up to this size
const MAX_PYVENV_CFG_BYTE_COUNT: u64 = 16 * 1024;

/// A longer name of an environment is cut, since the chip and the picker show it on one line
const MAX_NAME_CHAR_COUNT: usize = 100;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One uv environment that a search found
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Environment {
    /// Folder that holds `.venv`, relative to the opened folder; empty for the opened folder itself
    pub folder: String,
    /// The `prompt` of `pyvenv.cfg`, or the folder's name when it has none
    pub name: String,
    /// Such as `3.12.8`; none when `pyvenv.cfg` names no version
    pub python_version: Option<String>,
    pub has_ipykernel: bool,
    /// `.venv/bin/python` leads to no program, such as in a `.venv` copied from another machine
    pub is_broken: bool,
}

/// The command that makes an environment, which the operator runs; Folio runs neither
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupCommand {
    /// `uv sync`, in a project folder
    UvSync,
    /// `uv venv`, in a folder with no project
    UvVenv,
}

/// What the notice of a notebook with no usable environment names
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupFix {
    pub command: SetupCommand,
    /// Where to run it, relative to the opened folder
    pub folder: String,
}

/// What one search found, which the picker and the start both read
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnvironmentSearch {
    pub machine: Machine,
    /// Nearest first; a broken environment stays in the list
    pub environment_list: Vec<Environment>,
    /// Present only when no environment of the list can run
    pub fix: Option<SetupFix>,
    /// The notebook's folder relative to the opened folder, where the search began
    pub first_folder: String,
    /// Full path of uv on that machine, or none when uv is missing
    pub uv_path: Option<String>,
}

/// What one folder of the search holds
#[derive(Debug, Clone, Default)]
struct FolderFinding {
    has_environment: bool,
    is_broken: bool,
    has_ipykernel: bool,
    is_project: bool,
    /// The kept lines of `.venv/pyvenv.cfg`
    cfg_text: String,
}

//////////////////////////////////////////////////////////////////////
// SEARCH ENVIRONMENTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Reads what one folder of this computer holds
/// - A folder that cannot be read counts as one that holds nothing
///
/// # Arguments
/// - `folder`: the full path of the folder
///
/// # Returns
/// - the finding
///
/// # Example
/// - Input: a project after `uv sync`
/// - Output: an environment and a project, with the lines of its `pyvenv.cfg`
fn se_look_folder(folder: &Path) -> FolderFinding {
    let venv = folder.join(".venv");
    let python_path = venv.join("bin/python");
    let mut cfg_content = Vec::new();
    // a file that cannot be read gives no name and no version, which the screen can do without
    let has_cfg = std::fs::File::open(venv.join("pyvenv.cfg"))
        .and_then(|file| {
            file.take(MAX_PYVENV_CFG_BYTE_COUNT)
                .read_to_end(&mut cfg_content)
        })
        .is_ok();
    let has_ipykernel = std::fs::read_dir(venv.join("lib")).is_ok_and(|entry_iter| {
        entry_iter.flatten().any(|entry| {
            entry.file_name().to_string_lossy().starts_with("python")
                && entry
                    .path()
                    .join("site-packages/ipykernel/__init__.py")
                    .is_file()
        })
    });
    FolderFinding {
        has_environment: has_cfg || python_path.symlink_metadata().is_ok(),
        is_broken: !is_program(&python_path),
        has_ipykernel,
        is_project: ["pyproject.toml", "uv.lock"]
            .iter()
            .any(|name| folder.join(name).is_file()),
        cfg_text: String::from_utf8_lossy(&cfg_content).into_owned(),
    }
}

/// - Looks into the folders on the server with one command
///
/// # Arguments
/// - `connection`: the open login
/// - `folder_list`: the full path of each folder, nearest first
///
/// # Returns
/// - one finding per folder, and the full path of uv
///
/// # Errors
/// - `Error::Ssh` when the command cannot run
/// - `Error::BadSearchAnswer` when its answer is not the one of the script
///
/// # Example
/// - Input: `/srv/research/notebooks` and `/srv/research`
/// - Output: two findings, and `Some("/home/me/.local/bin/uv")`
async fn se_look_remote(
    connection: &SshConnection,
    folder_list: &[String],
) -> Result<(Vec<FolderFinding>, Option<String>), Error> {
    let command = folder_list
        .iter()
        .fold(ServerCommand::new(SEARCH_SCRIPT), ServerCommand::argument);
    let output = connection
        .run_command(&command, MAX_SEARCH_ANSWER_BYTE_COUNT)
        .await?;
    if output.is_cut {
        Err(Error::BadSearchAnswer)
    } else {
        se_read_answer(&output.stdout, folder_list.len())
    }
}

/// - Reads the lines of the search script into one finding per folder
///
/// # Arguments
/// - `answer`: what the script printed
/// - `folder_count`: how many folders it was given
///
/// # Returns
/// - the findings in the order of the folders, and the full path of uv
///
/// # Errors
/// - `Error::BadSearchAnswer` for a line that the script does not print, or with no line about uv
///
/// # Example
/// - Input: `env 0`, `cfg 0 prompt = research`, and `uv=none`, for one folder
/// - Output: a folder with an environment, and `None`
fn se_read_answer(
    answer: &[u8],
    folder_count: usize,
) -> Result<(Vec<FolderFinding>, Option<String>), Error> {
    let mut finding_list = vec![FolderFinding::default(); folder_count];
    let mut uv_answer = None;
    for line in String::from_utf8_lossy(answer).lines() {
        if let Some(uv_path) = line.strip_prefix("uv=") {
            uv_answer = Some(uv_path.to_owned());
            continue;
        }
        let mut word_iter = line.splitn(3, ' ');
        let word = word_iter.next().unwrap_or_default();
        let finding = word_iter
            .next()
            .and_then(|number| number.parse::<usize>().ok())
            .and_then(|index| finding_list.get_mut(index))
            .ok_or(Error::BadSearchAnswer)?;
        match word {
            "env" => finding.has_environment = true,
            "broken" => {
                finding.has_environment = true;
                finding.is_broken = true;
            }
            "ipykernel" => finding.has_ipykernel = true,
            "project" => finding.is_project = true,
            "cfg" => {
                finding
                    .cfg_text
                    .push_str(word_iter.next().unwrap_or_default());
                finding.cfg_text.push('\n');
            }
            _ => return Err(Error::BadSearchAnswer),
        }
    }
    let uv_path = uv_answer.ok_or(Error::BadSearchAnswer)?;
    Ok((
        finding_list,
        Some(uv_path).filter(|uv_path| uv_path.starts_with('/')),
    ))
}

/// - Finds the name and the Python version of an environment
/// - uv writes `version_info`, and the standard `venv` writes `version` and quotes the name
///
/// # Arguments
/// - `cfg_text`: the lines of `pyvenv.cfg`
/// - `folder_name`: the name of the folder that holds `.venv`
///
/// # Returns
/// - the name, and the version with its first three numbers
///
/// # Example
/// - Input: `version_info = 3.12.8.final.0` with no `prompt`, in the folder `research`
/// - Output: `("research", Some("3.12.8"))`
fn se_read_pyvenv_cfg(cfg_text: &str, folder_name: &str) -> (String, Option<String>) {
    let find_value = |name: &str| {
        cfg_text
            .lines()
            .filter_map(|line| line.split_once('='))
            .find(|(key, _)| key.trim() == name)
            .map(|(_, value)| value.trim().trim_matches(['"', '\'']).to_owned())
            .filter(|value| !value.is_empty())
    };
    let name = find_value("prompt")
        .unwrap_or_else(|| folder_name.to_owned())
        .chars()
        .filter(|letter| !letter.is_control())
        .take(MAX_NAME_CHAR_COUNT)
        .collect();
    let python_version = find_value("version_info")
        .or_else(|| find_value("version"))
        .map(|version| {
            version
                .split('.')
                .take(3)
                .take_while(|part| part.starts_with(|letter: char| letter.is_ascii_digit()))
                .collect::<Vec<_>>()
                .join(".")
        })
        .filter(|version| !version.is_empty());
    (name, python_version)
}

/// - Names the command that makes an environment, when none can run
/// - A broken environment beside a project is made again by the project, and any other one by hand
///
/// # Arguments
/// - `finding_list`: what each folder holds, nearest first
/// - `folder_list`: the folders relative to the opened folder, in the same order
///
/// # Returns
/// - the command and its folder, or `None` when an environment can run
///
/// # Example
/// - Input: a project folder above the notebook's folder, and no `.venv`
/// - Output: `uv sync` in the project folder
fn se_choose_fix(finding_list: &[FolderFinding], folder_list: &[String]) -> Option<SetupFix> {
    let can_run = finding_list
        .iter()
        .any(|finding| finding.has_environment && !finding.is_broken);
    let nearest = finding_list
        .iter()
        .position(|finding| finding.has_environment || finding.is_project);
    let command = match nearest.and_then(|index| finding_list.get(index)) {
        Some(finding) if finding.is_project => SetupCommand::UvSync,
        _ => SetupCommand::UvVenv,
    };
    folder_list
        .get(nearest.unwrap_or_default())
        .filter(|_| !can_run)
        .map(|folder| SetupFix {
            command,
            folder: folder.clone(),
        })
}

/// - Finds the uv environments and projects of a notebook, and where uv is
///
/// # Arguments
/// - `place`: the notebook
/// - `local_uv`: the look-up of uv on this computer
///
/// # Returns
/// - the environments nearest first, and the command that makes one when none can run
///
/// # Errors
/// - `Error::BadPath` for a notebook outside the opened folder
/// - `Error::Ssh` or `Error::BadSearchAnswer` when the server cannot be searched
///
/// # Example
/// - Input: `notebooks/prices.ipynb` in a project after `uv sync`
/// - Output: one environment in the opened folder, with its name and Python version
pub(crate) async fn search_environments(
    place: &NotebookPlace,
    local_uv: &LocalUv,
) -> Result<EnvironmentSearch, Error> {
    let folder_list = list_search_folders(&place.notebook_path)?;
    let full_list: Vec<String> = folder_list
        .iter()
        .map(|folder| place.full_folder(folder))
        .collect();
    let (finding_list, uv_path) = match &place.connection {
        Some(connection) => se_look_remote(connection, &full_list).await?,
        None => {
            let path_list: Vec<PathBuf> = full_list.iter().map(PathBuf::from).collect();
            let finding_list = tokio::task::spawn_blocking(move || {
                path_list
                    .iter()
                    .map(|folder| se_look_folder(folder))
                    .collect()
            })
            .await
            .map_err(|err| Error::io("search the folders of the notebook")(err.into()))?;
            let uv_path = local_uv.find().await;
            (
                finding_list,
                uv_path.map(|path| path.to_string_lossy().into_owned()),
            )
        }
    };
    let environment_list: Vec<Environment> = finding_list
        .iter()
        .zip(folder_list.iter().zip(&full_list))
        .filter(|(finding, _)| finding.has_environment)
        .map(|(finding, (folder, full_folder))| {
            let folder_name = full_folder.rsplit('/').next().unwrap_or_default();
            let (name, python_version) = se_read_pyvenv_cfg(&finding.cfg_text, folder_name);
            Environment {
                folder: folder.clone(),
                name,
                python_version,
                has_ipykernel: finding.has_ipykernel,
                is_broken: finding.is_broken,
            }
        })
        .collect();
    tracing::info!(
        folder_count = folder_list.len(),
        environment_count = environment_list.len(),
        has_uv = uv_path.is_some(),
        is_remote = place.connection.is_some(),
        "environments_searched"
    );
    Ok(EnvironmentSearch {
        machine: place.machine(),
        environment_list,
        fix: se_choose_fix(&finding_list, &folder_list),
        first_folder: folder_list.into_iter().next().unwrap_or_default(),
        uv_path,
    })
}
