//! notebook_runner.rs — the Pythons of one window
//! - Starts each one within the window's places, and stops them all when the window goes

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    ffi::OsString,
    fs::DirBuilder,
    os::unix::fs::DirBuilderExt,
    path::PathBuf,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use tokio::{sync::Semaphore, task::JoinSet};

use crate::{
    EnvironmentSearch, Error, KernelOutput, NotebookKernel, NotebookPlace,
    environment_search::search_environments,
    kernel::{KernelStart, start_kernel_task},
    notebook_place::list_search_folders,
    start_command::{QUIET_LIMIT, choose_start_case},
    uv_finder::LocalUv,
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// - Each remote Python takes a session of the login
/// - With the 5 that Folio uses, 8 stay under the 10 that an OpenSSH server allows
pub const MAX_RUNNING_PER_WINDOW: usize = 3;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// What a test changes in the way a runner starts Python
#[derive(Debug, Clone)]
pub struct RunnerTestOptions {
    /// Added to the variables of each local start, such as `UV_CACHE_DIR`
    pub variable_list: Vec<(String, String)>,
    /// Replaces every folder where uv is looked for on this computer, and the login shell
    pub uv_folder_list: Option<Vec<PathBuf>>,
    pub quiet_limit: Duration,
    pub is_pinging: bool,
}

/// What every clone of a runner shares
#[derive(Debug)]
struct RunnerShared {
    bytecode_folder: PathBuf,
    local_uv: LocalUv,
    place_semaphore: Arc<Semaphore>,
    kernel_list: Mutex<Vec<NotebookKernel>>,
    test_options: Option<RunnerTestOptions>,
}

/// The Pythons of one window: its search, its starts, its places, and its stop
#[derive(Debug, Clone)]
pub struct NotebookRunner {
    shared: Arc<RunnerShared>,
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK RUNNER MANAGER
//////////////////////////////////////////////////////////////////////

impl NotebookRunner {
    /// - Prepares the runner of a window; nothing runs yet
    ///
    /// # Arguments
    /// - `bytecode_folder`: where the Pythons of this computer write their bytecode, so none of it
    ///   lands in a project
    ///
    /// # Returns
    /// - the runner
    ///
    /// # Example
    /// - Input: a folder inside Folio's cache folder
    /// - Output: a runner with no Python
    pub fn new(bytecode_folder: PathBuf) -> Self {
        Self::with_options(bytecode_folder, None)
    }

    /// - Prepares a runner with the changes of a test
    /// - It exists only in a debug build, so nothing changes how an installed Folio starts Python
    ///
    /// # Arguments
    /// - `bytecode_folder`: as for `new`
    /// - `options`: the changes
    ///
    /// # Returns
    /// - the runner
    ///
    /// # Example
    /// - Input: an empty `uv_folder_list`
    /// - Output: a runner that finds no uv
    #[cfg(debug_assertions)]
    pub fn for_test(bytecode_folder: PathBuf, options: RunnerTestOptions) -> Self {
        Self::with_options(bytecode_folder, Some(options))
    }

    /// - Makes a runner for either constructor
    ///
    /// # Arguments
    /// - `bytecode_folder`: as for `new`
    /// - `test_options`: the changes of a test, or `None`
    ///
    /// # Returns
    /// - the runner
    ///
    /// # Example
    /// - Input: a folder and `None`
    /// - Output: the runner of `new`
    fn with_options(bytecode_folder: PathBuf, test_options: Option<RunnerTestOptions>) -> Self {
        let uv_folder_list = test_options
            .as_ref()
            .and_then(|options| options.uv_folder_list.clone());
        Self {
            shared: Arc::new(RunnerShared {
                bytecode_folder,
                local_uv: LocalUv::new(uv_folder_list),
                place_semaphore: Arc::new(Semaphore::new(MAX_RUNNING_PER_WINDOW)),
                kernel_list: Mutex::new(Vec::new()),
                test_options,
            }),
        }
    }

    /// - Lists the environments and projects of a notebook, nearest first, and where uv is
    /// - Starts no Python, so a notebook can be searched as soon as it opens
    ///
    /// # Arguments
    /// - `place`: the notebook
    ///
    /// # Returns
    /// - what the search found
    ///
    /// # Errors
    /// - `Error::BadPath` for a notebook outside the opened folder
    /// - `Error::Ssh` or `Error::BadSearchAnswer` when the server cannot be searched
    ///
    /// # Example
    /// - Input: a notebook in a folder with no environment, inside a project
    /// - Output: no environment, and `uv sync` in the project as the fix
    pub async fn search_environments(
        &self,
        place: &NotebookPlace,
    ) -> Result<EnvironmentSearch, Error> {
        search_environments(place, &self.shared.local_uv).await
    }

    /// - Starts the Python of a notebook in one environment of a search
    /// - A local Python gets the operator's own `PATH`, so a cell finds the programs that their
    ///   terminal finds
    ///
    /// # Arguments
    /// - `place`: the notebook, whose folder is the working folder
    /// - `search`: the last search of that notebook
    /// - `environment_folder`: the folder of the environment, as the search names it
    ///
    /// # Returns
    /// - the handle and the output at once; `Ready` follows in the output
    ///
    /// # Errors
    /// - `Error::EnvironmentGone`, `Error::EnvironmentBroken`, and `Error::UvMissing` for an
    ///   environment that cannot run
    /// - `Error::TooManyRunning` when the window runs `MAX_RUNNING_PER_WINDOW` Pythons
    /// - `Error::BadPath` for a notebook outside the opened folder
    /// - `Error::Io` when the bytecode folder cannot be made
    ///
    /// # Example
    /// - Input: a search with one environment in the opened folder, and an empty folder name
    /// - Output: a Python that starts
    pub async fn start_kernel(
        &self,
        place: NotebookPlace,
        search: &EnvironmentSearch,
        environment_folder: &str,
    ) -> Result<(NotebookKernel, KernelOutput), Error> {
        let shared = &self.shared;
        let folder_list = list_search_folders(&place.notebook_path)?;
        let environment = search
            .environment_list
            .iter()
            .find(|environment| environment.folder == environment_folder)
            .ok_or_else(|| Error::EnvironmentGone {
                folder: environment_folder.to_owned(),
            })?;
        if environment.is_broken {
            return Err(Error::EnvironmentBroken {
                folder: environment_folder.to_owned(),
            });
        }
        let case = choose_start_case(environment, search.uv_path.as_deref(), &search.machine)?;
        let place_permit = Arc::clone(&shared.place_semaphore)
            .try_acquire_owned()
            .map_err(|_| Error::TooManyRunning {
                limit: MAX_RUNNING_PER_WINDOW,
            })?;
        let mut variable_list: Vec<(OsString, OsString)> = Vec::new();
        if place.connection.is_none() {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&shared.bytecode_folder)
                .map_err(Error::io("make the folder for Python's bytecode"))?;
            let own_path = std::env::var_os("PATH").unwrap_or_default();
            let mut path_list = shared.local_uv.login_path().await.to_vec();
            for folder in std::env::split_paths(&own_path) {
                if !path_list.contains(&folder) {
                    path_list.push(folder);
                }
            }
            // a folder whose name holds a colon cannot stand in a PATH, and then the own one stays
            variable_list.push((
                "PATH".into(),
                std::env::join_paths(path_list).unwrap_or(own_path),
            ));
        }
        let test_options = shared.test_options.as_ref();
        variable_list.extend(
            test_options
                .iter()
                .flat_map(|options| &options.variable_list)
                .map(|(name, value)| (name.into(), value.into())),
        );
        let work_folder = folder_list.first().map_or("", String::as_str);
        let (kernel, output) = start_kernel_task(KernelStart {
            work_folder: place.full_folder(work_folder),
            environment_folder: environment_folder.to_owned(),
            case,
            python_path: format!(
                "{}/.venv/bin/python",
                place.full_folder(environment_folder).trim_end_matches('/')
            ),
            uv_path: search.uv_path.clone(),
            bytecode_folder: shared.bytecode_folder.clone(),
            quiet_limit: test_options.map_or(QUIET_LIMIT, |options| options.quiet_limit),
            is_pinging: test_options.is_none_or(|options| options.is_pinging),
            variable_list,
            place_permit,
            place,
        });
        let mut kernel_list = shared
            .kernel_list
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        kernel_list.retain(NotebookKernel::is_running);
        kernel_list.push(kernel.clone());
        Ok((kernel, output))
    }

    /// - Counts the Pythons of the window that run or start
    ///
    /// # Returns
    /// - the count, at most `MAX_RUNNING_PER_WINDOW`
    ///
    /// # Example
    /// - Input: two notebooks that ran a cell, one of them closed since
    /// - Output: `1`
    pub fn running_count(&self) -> usize {
        MAX_RUNNING_PER_WINDOW - self.shared.place_semaphore.available_permits()
    }

    /// - Stops every Python of the window at once, and returns once all have ended
    ///
    /// # Example
    /// - Input: a window with three Pythons that closes
    /// - Output: none of them left, after the time of the slowest one
    pub async fn stop_all(&self) {
        let kernel_list = std::mem::take(
            &mut *self
                .shared
                .kernel_list
                .lock()
                .unwrap_or_else(PoisonError::into_inner),
        );
        let mut stop_set: JoinSet<()> = kernel_list
            .into_iter()
            .map(|kernel| async move { kernel.stop().await })
            .collect();
        while stop_set.join_next().await.is_some() {}
    }
}
