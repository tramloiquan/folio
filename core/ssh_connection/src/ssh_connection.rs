//! ssh_connection.rs — one login to a server, its state, and the sessions inside it
//! - The SSH program logs in once and shares that login through a socket; every session uses it
//! - A task watches the program from the first question to the end, so a lost connection shows
//!   without anyone asking for it

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError, Weak,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use tempfile::TempDir;
use tokio::{
    net::UnixStream,
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
    time::{Instant, MissedTickBehavior, interval, sleep_until, timeout},
};

use crate::{
    Asker, CommandOutput, CommandStream, Error, FileTransfer, HostAddress, HostKeyQuestion,
    LoginProgress, SecretQuestion, ServerCommand, ShellStart, SshFiles,
    command_stream::{StreamOutcome, start_stream},
    login_question::{Prompt, read_prompt},
    login_report::LoginReport,
    password_helper::HelperDesk,
    route::{Machine, find_route},
    runtime_folder::{SETTINGS_NAME, SHARED_SOCKET_NAME, make_runtime_folder, random_hex},
    session::{SessionOutcome, open_shell_start, open_transfer, run_session},
    ssh_process::{SshProcess, ssh_command},
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// - The longest a request to the server may take; a request that takes longer counts as a lost
///   connection
/// - A caller of `open_file_transfer` puts it on each request of its own
pub const REQUEST_TIME_LIMIT: Duration = Duration::from_secs(30);

/// The longest a login may stand still while no question is open
pub(crate) const LOGIN_TIME_LIMIT: Duration = Duration::from_secs(30);

/// How often a login looks for the socket of the shared connection
const SHARED_SOCKET_CHECK_TIME: Duration = Duration::from_millis(50);

/// The end of a login is noticed this soon after a session has noticed it
const LOST_TIME_LIMIT: Duration = Duration::from_secs(1);

/// Commands of `run_command` at the same time
const MAX_COMMAND_COUNT: usize = 1;

/// - Commands of `open_command` at the same time, a search and a file listing
/// - With the file transfer and the shell, far below the 10 sessions a server allows
const MAX_STREAM_COUNT: usize = 2;

/// - Commands of `open_input_command` at the same time, one for each running notebook Python
/// - With the 5 sessions above, 8 stay under the 10 that a server allows
const MAX_INPUT_COMMAND_COUNT: usize = 3;

/// Events that wait for the Connect screen; progress lines are few
const EVENT_ROOM: usize = 16;

/// Numbers the logins of this run of Folio, so the end of an old one never touches a new one
static LOGIN_COUNT: AtomicU64 = AtomicU64::new(1);

/// Bytes of the marker that parts a greeting from a result
const MARKER_BYTE_COUNT: usize = 16;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// What a connection needs from the program it runs in
#[derive(Debug, Clone)]
pub struct SshOptions {
    /// The full path of a program whose `main` calls `run_password_helper`
    pub helper_program: PathBuf,
    pub files: SshFiles,
}

/// Where the connection of a window stands
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionState {
    /// Not logged in yet, or closed on purpose
    NotConnected,
    LoggingIn,
    Connected,
    /// The login ended without being asked to
    Lost,
}

/// Reports each change of the state, without keeping the connection open
#[derive(Debug, Clone)]
pub struct ConnectionWatch {
    receiver: watch::Receiver<ConnectionState>,
}

impl ConnectionWatch {
    /// - Waits for the next change; dropping the wait loses nothing
    ///
    /// # Returns
    /// - the new state, or `None` once the connection was dropped
    ///
    /// # Example
    /// - Input: the network stops while connected
    /// - Output: `Some(ConnectionState::Lost)`, 45 seconds later at the latest
    pub async fn next_change(&mut self) -> Option<ConnectionState> {
        self.receiver
            .changed()
            .await
            .ok()
            .map(|()| *self.receiver.borrow_and_update())
    }
}

/// What happens during a login
#[derive(Debug)]
pub enum LoginEvent {
    Progress(LoginProgress),
    /// An unknown host key, which the operator compares and trusts
    HostKey(HostKeyQuestion),
    /// A password or passphrase, which the operator types
    Secret(SecretQuestion),
    /// The login is open; no event follows
    Connected,
}

/// A login under way; dropping it before `Connected` cancels it
#[derive(Debug)]
pub struct Login {
    machine_list: Vec<String>,
    event_receiver: mpsc::Receiver<Result<LoginEvent, Error>>,
}

impl Login {
    /// - Names each machine that this login passes, the server last
    ///
    /// # Returns
    /// - the names, as the operator's settings write them
    ///
    /// # Example
    /// - Input: a server `inner` behind the jump host `jump`
    /// - Output: `["jump", "inner"]`
    pub fn machine_list(&self) -> &[String] {
        &self.machine_list
    }

    /// - Waits for the next step or question
    ///
    /// # Returns
    /// - the event; after a question, the next one comes once it is answered
    ///
    /// # Errors
    /// - `Error::HostKeyChanged`, `Error::LoginRefused`, `Error::LocalNetworkBlocked`,
    ///   `Error::MachineAway`, `Error::NoSshServer`, `Error::NoAnswer`, `Error::HostNotFound`, or
    ///   `Error::LoginFailed` when the login ended without success
    /// - `Error::LoginCancelled` when a question was dropped, the connection was closed, or the
    ///   login is over
    ///
    /// # Example
    /// - Input: a login with a password
    /// - Output: three steps, `Secret` with `Asker::Account`, one more step, and `Connected`
    pub async fn next_event(&mut self) -> Result<LoginEvent, Error> {
        self.event_receiver
            .recv()
            .await
            .unwrap_or(Err(Error::LoginCancelled))
    }
}

/// The handle to a login that a task watches; dropping it ends the login
#[derive(Debug)]
struct OpenLogin {
    id: u64,
    shared_socket: PathBuf,
    /// Never sent on: the task ends when this end is gone
    stop_sender: oneshot::Sender<()>,
    end_receiver: oneshot::Receiver<()>,
}

/// The state that every clone of a connection shares
#[derive(Debug)]
struct SharedState {
    address: HostAddress,
    options: SshOptions,
    state_sender: watch::Sender<ConnectionState>,
    login: Mutex<Option<OpenLogin>>,
    command_room: Semaphore,
    stream_room: Arc<Semaphore>,
    /// The places of `open_input_command`, which a fourth command does not wait for
    input_room: Arc<Semaphore>,
}

impl SharedState {
    /// - Locks the present login; the state changes only under this lock
    ///
    /// # Returns
    /// - the login, or nothing when none is open
    ///
    /// # Example
    /// - Input: a connection that is lost
    /// - Output: `None`
    fn lock_login(&self) -> MutexGuard<'_, Option<OpenLogin>> {
        self.login.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// - Moves one login to a new state, unless another login has taken its place
    ///
    /// # Arguments
    /// - `login_id`: the login that changed
    /// - `state`: its new state; `NotConnected` and `Lost` also end it
    ///
    /// # Example
    /// - Input: login `1` is lost while login `2` is open
    /// - Output: nothing changes
    fn change_state(&self, login_id: u64, state: ConnectionState) {
        let mut login = self.lock_login();
        if login.as_ref().is_some_and(|login| login.id == login_id) {
            if matches!(state, ConnectionState::NotConnected | ConnectionState::Lost) {
                *login = None;
            }
            self.state_sender.send_replace(state);
        }
    }
}

/// Everything a login needs while it runs
#[derive(Debug)]
struct LoginRun {
    process: SshProcess,
    desk: HelperDesk,
    shared_socket: PathBuf,
    files: SshFiles,
    route: Vec<Machine>,
    report: LoginReport,
    asked_set: HashSet<(u32, Asker)>,
    event_sender: mpsc::Sender<Result<LoginEvent, Error>>,
}

impl LoginRun {
    /// - Leads the login from the first message to the shared connection
    /// - The open connection shows as its socket, which the SSH program makes after the login, so
    ///   no message of a server can feign it
    ///
    /// # Errors
    /// - the errors of `Login::next_event`
    ///
    /// # Example
    /// - Input: a server that knows the operator's key
    /// - Output: `Ok(())`, after the steps went to the window
    async fn wait_for_login(&mut self) -> Result<(), Error> {
        let mut socket_check = interval(SHARED_SOCKET_CHECK_TIME);
        socket_check.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut deadline = Instant::now() + LOGIN_TIME_LIMIT;
        self.send_event(LoginEvent::Progress(self.report.progress()))
            .await?;
        loop {
            if self.shared_socket.exists() {
                break Ok(());
            }
            tokio::select! {
                message = self.process.next_message() => {
                    let Some(message) = message else {
                        break Err(self.report.end_error(&self.files).await);
                    };
                    for progress in self.report.read_message(&message) {
                        deadline = Instant::now() + LOGIN_TIME_LIMIT;
                        self.send_event(LoginEvent::Progress(progress)).await?;
                    }
                }
                stream = self.desk.accept() => {
                    self.pass_on_question(stream?).await?;
                    deadline = Instant::now() + LOGIN_TIME_LIMIT;
                }
                _ = socket_check.tick() => {}
                () = sleep_until(deadline) => {
                    break Err(self.report.time_limit_error());
                }
            }
        }
    }

    /// - Passes one question to the window, and its answer to the helper
    /// - The answer to a host key is the fingerprint itself, so the SSH program refuses any key but
    ///   the one the operator saw
    ///
    /// # Arguments
    /// - `stream`: the line of the helper
    ///
    /// # Errors
    /// - `Error::LoginCancelled` when the window dropped the question
    /// - `Error::HostKeyChanged` or `Error::LoginFailed` when the question must not be answered
    ///
    /// # Example
    /// - Input: `folio@10.0.0.5's password: `, for the second time
    /// - Output: the window gets `Secret` with `is_retry: true`
    async fn pass_on_question(&mut self, stream: UnixStream) -> Result<(), Error> {
        let Some(call) = self.desk.read_call(stream).await else {
            return Ok(());
        };
        // the program that Folio started logs in to the server, and any other one to a jump host
        let (jump_list, server) = self.route.split_at(self.route.len().saturating_sub(1));
        let candidate_list = if self.process.id() == Some(call.asking_process) {
            server
        } else {
            jump_list
        };
        let outcome = match read_prompt(&call.prompt, candidate_list)? {
            Prompt::HostKey {
                machine,
                key_type,
                fingerprint,
            } => {
                tracing::info!(machine, fingerprint, "unknown_host_key");
                let (reply, answer) = oneshot::channel();
                self.send_event(LoginEvent::HostKey(HostKeyQuestion {
                    machine,
                    key_type,
                    fingerprint: fingerprint.clone(),
                    reply,
                }))
                .await?;
                answer.await.map_err(|_| Error::LoginCancelled)?;
                call.answer(fingerprint.as_bytes()).await
            }
            Prompt::Secret(asker) => {
                let is_retry = !self.asked_set.insert((call.asking_process, asker.clone()));
                match &asker {
                    Asker::KeyFile { path } => tracing::info!(path, is_retry, "secret_wanted"),
                    Asker::Account { machine, .. } => {
                        tracing::info!(machine, is_retry, "secret_wanted");
                    }
                    // the words of a server may repeat what the operator typed before
                    Asker::Server { machine, .. } => {
                        tracing::info!(machine, is_retry, "server_dialog");
                    }
                    Asker::Program { .. } => tracing::info!(is_retry, "program_dialog"),
                }
                let (reply, answer) = oneshot::channel();
                self.send_event(LoginEvent::Secret(SecretQuestion {
                    asker,
                    is_retry,
                    reply,
                }))
                .await?;
                let secret = answer.await.map_err(|_| Error::LoginCancelled)?;
                call.answer(secret.as_bytes()).await
            }
        };
        // a helper that is gone means that the SSH program is ending, and its end has the reason
        if let Err(err) = outcome {
            tracing::warn!(error = %err, "answer_not_taken");
        }
        Ok(())
    }

    /// - Sends one event to the window
    ///
    /// # Arguments
    /// - `event`: the event
    ///
    /// # Errors
    /// - `Error::LoginCancelled` when the window has dropped the login
    ///
    /// # Example
    /// - Input: `LoginEvent::Connected`
    /// - Output: the Connect screen goes on to the folder step
    async fn send_event(&self, event: LoginEvent) -> Result<(), Error> {
        self.event_sender
            .send(Ok(event))
            .await
            .map_err(|_| Error::LoginCancelled)
    }
}

//////////////////////////////////////////////////////////////////////
// SSH CONNECTION MANAGER
//////////////////////////////////////////////////////////////////////

/// - The connection of one window to one server, through every login it makes
/// - A clone is cheap and means the same connection; dropping the last one closes it
#[derive(Debug, Clone)]
pub struct SshConnection {
    shared: Arc<SharedState>,
}

impl SshConnection {
    /// - Prepares a connection; nothing reaches the network yet
    ///
    /// # Arguments
    /// - `address`: the server
    /// - `options`: the password helper and the SSH files
    ///
    /// # Returns
    /// - a connection in the state `NotConnected`
    ///
    /// # Example
    /// - Input: the address `web-01`
    /// - Output: a connection that waits for `log_in`
    pub fn new(address: HostAddress, options: SshOptions) -> Self {
        Self {
            shared: Arc::new(SharedState {
                address,
                options,
                state_sender: watch::Sender::new(ConnectionState::NotConnected),
                login: Mutex::new(None),
                command_room: Semaphore::new(MAX_COMMAND_COUNT),
                stream_room: Arc::new(Semaphore::new(MAX_STREAM_COUNT)),
                input_room: Arc::new(Semaphore::new(MAX_INPUT_COMMAND_COUNT)),
            }),
        }
    }

    /// - Gives the server's address
    ///
    /// # Returns
    /// - the address given to `new`
    ///
    /// # Example
    /// - Input: a connection to `web-01`
    /// - Output: `web-01`
    pub fn address(&self) -> &HostAddress {
        &self.shared.address
    }

    /// - Gives the present state
    ///
    /// # Returns
    /// - the state
    ///
    /// # Example
    /// - Input: a new connection
    /// - Output: `ConnectionState::NotConnected`
    pub fn state(&self) -> ConnectionState {
        *self.shared.state_sender.borrow()
    }

    /// - Gives a watch that reports each change from now on
    ///
    /// # Returns
    /// - the watch, which does not keep the connection open
    ///
    /// # Example
    /// - Input: an open connection
    /// - Output: a watch whose next change is `Lost` or `NotConnected`
    pub fn watch(&self) -> ConnectionWatch {
        ConnectionWatch {
            receiver: self.shared.state_sender.subscribe(),
        }
    }

    /// - Starts a login, also after a lost connection, with all checks and questions made anew
    ///
    /// # Returns
    /// - the login, whose events lead the operator through it
    ///
    /// # Errors
    /// - `Error::AlreadyConnected` when a login is open or under way, since a window has one login
    /// - `Error::BadSettings` when the SSH settings cannot be used
    /// - `Error::Io` when the SSH program or its private folder cannot be made
    ///
    /// # Example
    /// - Input: a connection to `web-01`
    /// - Output: a login whose first event is the step `ReachingServer`
    pub async fn log_in(&self) -> Result<Login, Error> {
        self.check_no_login(self.shared.lock_login().as_ref())?;
        let options = &self.shared.options;
        let folder = make_runtime_folder()?;
        let settings_file = folder.path().join(SETTINGS_NAME);
        let shared_socket = folder.path().join(SHARED_SOCKET_NAME);
        options.files.write_settings(&settings_file)?;
        let route = find_route(&settings_file, &self.shared.address).await?;
        let desk = HelperDesk::open(folder.path())?;
        let mut command = ssh_command();
        command
            .args(["-v", "-N", "-T", "-F"])
            .arg(&settings_file)
            .args(["-o", "ControlMaster=yes", "-o"])
            .arg(format!("ControlPath={}", shared_socket.display()));
        self.shared.address.add_to(&mut command);
        desk.add_variables(&mut command, &options.helper_program);

        let (event_sender, event_receiver) = mpsc::channel(EVENT_ROOM);
        let (stop_sender, stop_receiver) = oneshot::channel();
        let (end_sender, end_receiver) = oneshot::channel();
        let machine_list = route.iter().map(|machine| machine.name.clone()).collect();
        let login_id = {
            let mut login = self.shared.lock_login();
            // another caller may have started one while the settings were read
            self.check_no_login(login.as_ref())?;
            let run = LoginRun {
                process: SshProcess::start(command)?,
                desk,
                shared_socket: shared_socket.clone(),
                files: options.files.clone(),
                report: LoginReport::new(&route),
                route,
                asked_set: HashSet::new(),
                event_sender,
            };
            let id = LOGIN_COUNT.fetch_add(1, Ordering::Relaxed);
            *login = Some(OpenLogin {
                id,
                shared_socket,
                stop_sender,
                end_receiver,
            });
            self.shared
                .state_sender
                .send_replace(ConnectionState::LoggingIn);
            let shared = Arc::downgrade(&self.shared);
            tokio::spawn(async move {
                watch_login(run, shared, id, folder, stop_receiver).await;
                // nobody may be waiting for the end
                let _ = end_sender.send(());
            });
            id
        };
        tracing::info!(host = %self.shared.address, login_id, "login_started");
        Ok(Login {
            machine_list,
            event_receiver,
        })
    }

    /// - Runs one command on the server and waits for its end; other commands wait meanwhile
    ///
    /// # Arguments
    /// - `command`: the script and its values
    /// - `max_byte_count`: how much of the output the caller wants; more is cut
    ///
    /// # Returns
    /// - the exit code and the output, without what the server's start-up files print
    ///
    /// # Errors
    /// - `Error::ConnectionLost` when the connection ends, or when the command takes longer than
    ///   `REQUEST_TIME_LIMIT`; whether the command ran is unknown then
    /// - `Error::NotConnected` without a login
    /// - `Error::SessionRefused` or `Error::CommandRefused` when the server does not run it
    /// - `Error::BadCommand` when it cannot be sent
    ///
    /// # Example
    /// - Input: `ServerCommand::new("ls -- \"$1\"").argument("/srv")`
    /// - Output: exit code `0` and the names in `/srv`
    pub async fn run_command(
        &self,
        command: &ServerCommand,
        max_byte_count: usize,
    ) -> Result<CommandOutput, Error> {
        let marker = new_marker()?;
        let command_line = command.encode(&marker)?;
        let _place = self
            .shared
            .command_room
            .acquire()
            .await
            .map_err(|_| self.gone_error())?;
        let (login_id, shared_socket) = self.present_login()?;
        let session = run_session(&shared_socket, &command_line, &marker, max_byte_count);
        match timeout(REQUEST_TIME_LIMIT, session).await {
            Ok(Ok(SessionOutcome::Answered(output))) => {
                // a login that ends cuts the output of its commands, and looks like exit code 255
                let is_complete = output.is_cut || output.exit_code.is_some_and(|code| code != 255);
                if is_complete || !self.is_login_gone(login_id).await {
                    Ok(output)
                } else {
                    Err(self.gone_error())
                }
            }
            Ok(Ok(SessionOutcome::Unanswered {
                has_ssh_failed: true,
                message,
            })) => Err(self.explain_session_end(login_id, message).await),
            Ok(Ok(SessionOutcome::Unanswered { message, .. })) => Err(Error::CommandRefused {
                host: self.shared.address.host().to_owned(),
                message,
            }),
            Ok(Err(err)) => Err(err),
            Err(_) => {
                self.report_lost();
                Err(self.gone_error())
            }
        }
    }

    /// - Starts a command whose output is read while it runs, such as a long search
    /// - It does not hold up `run_command`, and has no time limit of its own once it runs
    /// - A third stream waits until one of the two has ended
    ///
    /// # Arguments
    /// - `command`: a script that reads its input, and ends all it started when the input closes
    ///
    /// # Returns
    /// - the stream; dropping it closes the input of the script
    ///
    /// # Errors
    /// - `Error::NotConnected` or `Error::ConnectionLost` without a login, also when the server
    ///   does not start the command within `REQUEST_TIME_LIMIT`
    /// - `Error::SessionRefused` or `Error::CommandRefused` when the server does not run it
    /// - `Error::BadCommand` when it cannot be sent
    ///
    /// # Example
    /// - Input: a script that prints each line it finds
    /// - Output: a stream whose `read` gives the lines as they are found
    pub async fn open_command(&self, command: &ServerCommand) -> Result<CommandStream, Error> {
        let place = Arc::clone(&self.shared.stream_room)
            .acquire_owned()
            .await
            .map_err(|_| self.gone_error())?;
        self.open_stream(command, place).await
    }

    /// - Starts a command that the caller writes to while it runs, such as the Python of a
    ///   notebook
    /// - It takes no place of `open_command`, so a search never waits behind it
    ///
    /// # Arguments
    /// - `command`: a script that reads its input, and ends all it started when the input closes
    ///
    /// # Returns
    /// - the stream, which `CommandStream::write` writes to; dropping it closes the input
    ///
    /// # Errors
    /// - `Error::TooManySessions` when `MAX_INPUT_COMMAND_COUNT` such commands run already
    /// - the errors of `open_command`
    ///
    /// # Example
    /// - Input: the script `cat`
    /// - Output: a stream that gives back each line written to it
    pub async fn open_input_command(
        &self,
        command: &ServerCommand,
    ) -> Result<CommandStream, Error> {
        let place = Arc::clone(&self.shared.input_room)
            .try_acquire_owned()
            .map_err(|_| Error::TooManySessions {
                host: self.shared.address.host().to_owned(),
                limit: MAX_INPUT_COMMAND_COUNT,
            })?;
        self.open_stream(command, place).await
    }

    /// - Starts a command as a stream, in the place that its caller took
    ///
    /// # Arguments
    /// - `command`: the script
    /// - `place`: the place that the stream holds until it has ended
    ///
    /// # Returns
    /// - the stream
    ///
    /// # Errors
    /// - the errors of `open_command`
    ///
    /// # Example
    /// - Input: the script of a search, with one of the two places of `open_command`
    /// - Output: the running search
    async fn open_stream(
        &self,
        command: &ServerCommand,
        place: OwnedSemaphorePermit,
    ) -> Result<CommandStream, Error> {
        let marker = new_marker()?;
        let command_line = command.encode(&marker)?;
        let (login_id, shared_socket) = self.present_login()?;
        let start = start_stream(
            self.clone(),
            login_id,
            &shared_socket,
            &command_line,
            &marker,
            place,
        );
        match timeout(REQUEST_TIME_LIMIT, start).await {
            Ok(Ok(StreamOutcome::Running(stream))) => Ok(*stream),
            Ok(Ok(StreamOutcome::Unanswered {
                has_ssh_failed: true,
                message,
            })) => Err(self.explain_session_end(login_id, message).await),
            Ok(Ok(StreamOutcome::Unanswered { message, .. })) => Err(Error::CommandRefused {
                host: self.shared.address.host().to_owned(),
                message,
            }),
            Ok(Err(err)) => Err(err),
            Err(_) => {
                self.report_lost();
                Err(self.gone_error())
            }
        }
    }

    /// - Opens an SFTP session, whose protocol the caller speaks
    /// - The caller puts `REQUEST_TIME_LIMIT` on each request, and calls `report_lost` when one
    ///   runs out of time
    ///
    /// # Returns
    /// - the stream and its session; a refused session shows as a stream that ends at once, and
    ///   `TransferSession::end_reason` says why
    ///
    /// # Errors
    /// - `Error::NotConnected` or `Error::ConnectionLost` without a login
    /// - `Error::Io` when the SSH program cannot be started
    ///
    /// # Example
    /// - Input: an open connection
    /// - Output: a stream for an SFTP client
    pub async fn open_file_transfer(&self) -> Result<FileTransfer, Error> {
        let (login_id, shared_socket) = self.present_login()?;
        open_transfer(self.clone(), login_id, &shared_socket)
    }

    /// - Gives the program and the arguments of a shell on the server, to run under a terminal
    /// - Starts nothing: the caller owns the terminal, and runs the program in it
    ///
    /// # Arguments
    /// - `folder`: the folder on the server where the shell starts
    ///
    /// # Returns
    /// - the start, bound to the present login
    ///
    /// # Errors
    /// - `Error::NotConnected` or `Error::ConnectionLost` without a login
    /// - `Error::BadCommand` when the folder holds a zero byte
    /// - `Error::Io` when the operating system gives no random bytes
    ///
    /// # Example
    /// - Input: an open connection and `/srv/app`
    /// - Output: the SSH program and the arguments that give a shell in `/srv/app`
    pub fn prepare_shell(&self, folder: &[u8]) -> Result<ShellStart, Error> {
        let (login_id, shared_socket) = self.present_login()?;
        open_shell_start(self.clone(), login_id, &shared_socket, folder)
    }

    /// - Gives the connection up as lost, because a request got no answer in time
    ///
    /// # Example
    /// - Input: a read over SFTP took 30 seconds
    /// - Output: the state `Lost`, and the SSH program ends
    pub fn report_lost(&self) {
        let login_id = self.shared.lock_login().as_ref().map(|login| login.id);
        if let Some(login_id) = login_id
            && self.state() == ConnectionState::Connected
        {
            tracing::warn!(host = %self.shared.address, login_id, "request_timed_out");
            self.shared.change_state(login_id, ConnectionState::Lost);
        }
    }

    /// - Closes the connection or cancels its login, and waits until the SSH program has ended
    ///
    /// # Example
    /// - Input: the window closes
    /// - Output: the state `NotConnected`, no process, and no private folder
    pub async fn close(&self) {
        let login = {
            let mut login = self.shared.lock_login();
            self.shared
                .state_sender
                .send_replace(ConnectionState::NotConnected);
            login.take()
        };
        if let Some(login) = login {
            drop(login.stop_sender);
            // an error means that the task is gone, and the program with it
            let _ = login.end_receiver.await;
            tracing::info!(host = %self.shared.address, login_id = login.id, "connection_closed");
        }
    }

    /// - Finds out why a session ended without a result
    ///
    /// # Arguments
    /// - `login_id`: the login that the session belonged to
    /// - `message`: what the session said
    ///
    /// # Returns
    /// - the end of the login, when there was one, and otherwise `Error::SessionRefused`
    ///
    /// # Example
    /// - Input: `Session open refused by peer`, with the login still open
    /// - Output: `Error::SessionRefused`
    pub(crate) async fn explain_session_end(&self, login_id: u64, message: String) -> Error {
        if self.is_login_gone(login_id).await {
            self.gone_error()
        } else {
            Error::SessionRefused {
                host: self.shared.address.host().to_owned(),
                message,
            }
        }
    }

    /// - Tells whether a login has ended, and waits a moment for its last message
    /// - A session can notice the end before the task that watches the SSH program does
    ///
    /// # Arguments
    /// - `login_id`: the login
    ///
    /// # Returns
    /// - `false` when the login is still open
    ///
    /// # Example
    /// - Input: the SSH program was killed 10 ms ago
    /// - Output: `true`
    async fn is_login_gone(&self, login_id: u64) -> bool {
        let is_present = || {
            self.shared
                .lock_login()
                .as_ref()
                .is_some_and(|login| login.id == login_id)
        };
        let mut state_receiver = self.shared.state_sender.subscribe();
        let wait_for_end = async {
            // the sender lives as long as this connection, so a change always arrives
            while is_present() && state_receiver.changed().await.is_ok() {}
        };
        timeout(LOST_TIME_LIMIT, wait_for_end).await.is_ok()
    }

    /// - Gives the login that a session can use
    ///
    /// # Returns
    /// - the number of the login and its shared socket
    ///
    /// # Errors
    /// - `Error::ConnectionLost` or `Error::NotConnected` when no login is open
    ///
    /// # Example
    /// - Input: an open connection
    /// - Output: `1` and `/tmp/folio-ssh-812-Xa91/shared`
    pub(crate) fn present_login(&self) -> Result<(u64, PathBuf), Error> {
        let login = self.shared.lock_login();
        match login.as_ref() {
            Some(login) if self.state() == ConnectionState::Connected => {
                Ok((login.id, login.shared_socket.clone()))
            }
            _ => Err(self.gone_error()),
        }
    }

    /// - Says that no login is open, and whether it was lost
    ///
    /// # Returns
    /// - `Error::ConnectionLost` in the state `Lost`, and otherwise `Error::NotConnected`
    ///
    /// # Example
    /// - Input: a connection that was closed
    /// - Output: `Error::NotConnected`
    fn gone_error(&self) -> Error {
        let host = self.shared.address.host().to_owned();
        match self.state() {
            ConnectionState::Lost => Error::ConnectionLost { host },
            _ => Error::NotConnected { host },
        }
    }

    /// - Refuses a second login, since each window has one
    ///
    /// # Arguments
    /// - `login`: the present login
    ///
    /// # Errors
    /// - `Error::AlreadyConnected` when there is one
    ///
    /// # Example
    /// - Input: a login under way
    /// - Output: `Error::AlreadyConnected`
    fn check_no_login(&self, login: Option<&OpenLogin>) -> Result<(), Error> {
        match login {
            Some(_) => Err(Error::AlreadyConnected {
                host: self.shared.address.host().to_owned(),
            }),
            None => Ok(()),
        }
    }
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Makes the digits that part the greeting of a server from a result
///
/// # Returns
/// - `MARKER_BYTE_COUNT * 2` random digits
///
/// # Errors
/// - `Error::Io` when the operating system gives no random bytes
///
/// # Example
/// - Input: no value
/// - Output: digits such as `40871265093817264509381726450938`
fn new_marker() -> Result<String, Error> {
    Ok(random_hex(MARKER_BYTE_COUNT)?
        .bytes()
        .map(|byte| char::from(b'0' + byte % 10))
        .collect())
}

//////////////////////////////////////////////////////////////////////
// WATCH LOGIN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Carries one login from its first message to its end, and cleans up after it
/// - Ends the SSH program and deletes the private folder in every case
///
/// # Arguments
/// - `run`: the started login
/// - `shared`: the connection, which may be dropped meanwhile
/// - `login_id`: the number of this login
/// - `folder`: the private folder
/// - `stop_receiver`: resolves when the connection is closed or dropped
///
/// # Example
/// - Input: a login that opens, and a network that stops an hour later
/// - Output: the state `Connected`, then `Lost`, and no process left
async fn watch_login(
    mut run: LoginRun,
    shared: Weak<SharedState>,
    login_id: u64,
    folder: TempDir,
    mut stop_receiver: oneshot::Receiver<()>,
) {
    let change_state = |state| {
        if let Some(shared) = shared.upgrade() {
            shared.change_state(login_id, state);
        }
    };
    let event_sender = run.event_sender.clone();
    let mut outcome = tokio::select! {
        _ = &mut stop_receiver => Err(Error::LoginCancelled),
        () = event_sender.closed() => Err(Error::LoginCancelled),
        outcome = run.wait_for_login() => outcome,
    };
    if outcome.is_ok() {
        change_state(ConnectionState::Connected);
        outcome = run.send_event(LoginEvent::Connected).await;
    }
    // no question is answered from here on, since the socket of the helper closes with the desk
    let LoginRun {
        mut process, desk, ..
    } = run;
    drop(desk);
    match outcome {
        Ok(()) => {
            tracing::info!(login_id, "login_opened");
            drop(event_sender);
            tokio::select! {
                _ = &mut stop_receiver => {}
                last_message = wait_for_end(&mut process) => {
                    let is_silent = last_message.starts_with("Timeout, server ");
                    tracing::warn!(login_id, is_silent, "connection_lost");
                    change_state(ConnectionState::Lost);
                }
            }
            process.stop().await;
            drop(folder);
        }
        Err(err) => {
            // these two can hold words of a server, which may repeat what the operator typed
            let reason = match &err {
                Error::LoginFailed { machine, .. } => format!("the login to {machine} failed"),
                Error::NoAnswer { machine, port, .. } => {
                    format!("{machine} did not answer on port {port}")
                }
                _ => err.to_string(),
            };
            tracing::warn!(login_id, reason, "login_failed");
            process.stop().await;
            drop(folder);
            change_state(ConnectionState::NotConnected);
            // the window may have dropped the login, and then nobody needs the reason
            let _ = event_sender.send(Err(err)).await;
        }
    }
}

/// - Reads and drops the messages of an open connection until the SSH program ends
///
/// # Arguments
/// - `process`: the SSH program
///
/// # Returns
/// - its last message that is not a detail
///
/// # Example
/// - Input: a server that stays silent for 45 seconds
/// - Output: `Timeout, server web-01 not responding.`
async fn wait_for_end(process: &mut SshProcess) -> String {
    let mut last_message = String::new();
    while let Some(message) = process.next_message().await {
        if !message.starts_with("debug") {
            last_message = message;
        }
    }
    last_message
}
