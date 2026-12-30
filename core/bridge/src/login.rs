//! login.rs — the connection of a window to its server, its logins, and their questions
//! - A login is a stream of the page; closing the stream drops the login, which cancels it
//! - A question waits here under a number until the page answers it, and dropping it cancels
//! - Words of a server and every password stay out of the log

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU32, Ordering},
    },
};

use tokio::task::JoinSet;

use ssh_connection::{
    Asker, ConnectionState as SshState, ConnectionWatch, HostAddress, HostKeyQuestion, Login,
    LoginEvent, LoginStep as SshStep, Secret, SecretQuestion, SshConnection,
};

use crate::{
    bridge::Bridge,
    call_error::CallError,
    contract::{ConnectionInfo, ConnectionState, LoginMessage, LoginStep, Notice, SecretAsker},
    streams::{NoticeStreams, StreamSink},
    window::Window,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

impl From<SshState> for ConnectionState {
    /// - Puts the state of a connection into the form of the contract
    ///
    /// # Arguments
    /// - `state`: the state of the SSH connection
    ///
    /// # Returns
    /// - the same state
    ///
    /// # Example
    /// - Input: `Lost`
    /// - Output: `Lost`, which the page reads as `"lost"`
    fn from(state: SshState) -> Self {
        match state {
            SshState::NotConnected => Self::NotConnected,
            SshState::LoggingIn => Self::LoggingIn,
            SshState::Connected => Self::Connected,
            SshState::Lost => Self::Lost,
        }
    }
}

impl From<SshStep> for LoginStep {
    /// - Puts the step of a login into the form of the contract
    ///
    /// # Arguments
    /// - `step`: the step of the SSH connection
    ///
    /// # Returns
    /// - the same step
    ///
    /// # Example
    /// - Input: `CheckingHostKey`
    /// - Output: `CheckingHostKey`, which the page reads as `"checking_host_key"`
    fn from(step: SshStep) -> Self {
        match step {
            SshStep::ReachingServer => Self::ReachingServer,
            SshStep::CheckingHostKey => Self::CheckingHostKey,
            SshStep::LoggingIn => Self::LoggingIn,
            SshStep::Done => Self::Done,
        }
    }
}

impl From<Asker> for SecretAsker {
    /// - Puts who asks for a password into the form of the contract
    ///
    /// # Arguments
    /// - `asker`: who asks, as the SSH connection read it
    ///
    /// # Returns
    /// - the same asker
    ///
    /// # Example
    /// - Input: `Asker::KeyFile` for `~/.ssh/id_ed25519`
    /// - Output: `SecretAsker::KeyFile`, which the page reads as `{"kind":"key_file",…}`
    fn from(asker: Asker) -> Self {
        match asker {
            Asker::KeyFile { path } => Self::KeyFile { path },
            Asker::Account {
                machine,
                user,
                host,
            } => Self::Account {
                machine,
                user,
                host,
            },
            Asker::Server {
                machine,
                user,
                host,
                text,
            } => Self::Server {
                machine,
                user,
                host,
                text,
            },
            Asker::Program { text } => Self::Program { text },
        }
    }
}

/// A question of a login that waits for the page
#[derive(Debug)]
enum PendingQuestion {
    HostKey(HostKeyQuestion),
    Secret(SecretQuestion),
}

/// The questions of one login, by the number the page knows them by
#[derive(Debug, Default)]
pub(crate) struct QuestionDesk {
    question_map: Mutex<BTreeMap<u32, PendingQuestion>>,
    question_count: AtomicU32,
}

impl QuestionDesk {
    /// - Trusts the host key that a question showed
    ///
    /// # Arguments
    /// - `question_number`: the number the question came with
    ///
    /// # Errors
    /// - `CallError::QuestionGone` when no such question waits
    /// - `CallError::BadCall` when the question asks for a password, which then still waits
    ///
    /// # Example
    /// - Input: the number of an open host key question
    /// - Output: `Ok(())`, and the SSH program records the key
    pub(crate) fn trust_host_key(&self, question_number: u32) -> Result<(), CallError> {
        let mut question_map = self.lock();
        match question_map.remove(&question_number) {
            Some(PendingQuestion::HostKey(question)) => {
                question.trust();
                Ok(())
            }
            Some(question @ PendingQuestion::Secret(_)) => {
                question_map.insert(question_number, question);
                Err(CallError::bad_call("the question asks for a password"))
            }
            None => Err(CallError::QuestionGone),
        }
    }

    /// - Answers a question for a password or passphrase
    ///
    /// # Arguments
    /// - `question_number`: the number the question came with
    /// - `secret`: the answer, which is overwritten as soon as the password helper has it
    ///
    /// # Errors
    /// - `CallError::QuestionGone` when no such question waits
    /// - `CallError::BadCall` when the question is about a host key, which then still waits
    ///
    /// # Example
    /// - Input: the number of an open password question, and the password
    /// - Output: `Ok(())`, and the login goes on
    pub(crate) fn answer_secret(
        &self,
        question_number: u32,
        secret: Secret,
    ) -> Result<(), CallError> {
        let mut question_map = self.lock();
        match question_map.remove(&question_number) {
            Some(PendingQuestion::Secret(question)) => {
                question.answer(secret);
                Ok(())
            }
            Some(question @ PendingQuestion::HostKey(_)) => {
                question_map.insert(question_number, question);
                Err(CallError::bad_call("the question is about a host key"))
            }
            None => Err(CallError::QuestionGone),
        }
    }

    /// - Keeps a question until the page answers it
    ///
    /// # Arguments
    /// - `question`: the question
    ///
    /// # Returns
    /// - its number, which no other question of the window has
    ///
    /// # Example
    /// - Input: the first question of a window
    /// - Output: `1`
    fn add(&self, question: PendingQuestion) -> u32 {
        let question_number = self.question_count.fetch_add(1, Ordering::Relaxed) + 1;
        self.lock().insert(question_number, question);
        question_number
    }

    /// - Locks the questions
    ///
    /// # Returns
    /// - the map, until the guard is dropped
    ///
    /// # Example
    /// - Input: a login with no open question
    /// - Output: an empty map
    fn lock(&self) -> MutexGuard<'_, BTreeMap<u32, PendingQuestion>> {
        // Each change is one insert or remove, so a panic elsewhere leaves it whole
        self.question_map
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

/// A login that a page leads; dropping it cancels the login and every open question
#[derive(Debug)]
pub(crate) struct LoginTask {
    pub(crate) stream_number: u32,
    pub(crate) desk: Arc<QuestionDesk>,
    #[expect(dead_code, reason = "held only because dropping it ends the login")]
    task: JoinSet<()>,
}

/// The connection of a window; dropping it ends the notices of its state
#[derive(Debug)]
pub(crate) struct WindowConnection {
    pub(crate) connection: SshConnection,
    #[expect(dead_code, reason = "held only because dropping it ends the notices")]
    watch_task: JoinSet<()>,
}

impl WindowConnection {
    /// - Prepares a connection to a server, and starts to tell the page each change of its state
    ///
    /// # Arguments
    /// - `connection`: the connection, not logged in yet
    /// - `streams`: where the notices go
    ///
    /// # Returns
    /// - the connection of the window
    ///
    /// # Example
    /// - Input: a connection to `web-01`
    /// - Output: the page gets `connection_changed` with `logging_in` once a login starts
    pub(crate) fn new(connection: SshConnection, streams: Arc<NoticeStreams>) -> Self {
        let mut watch_task = JoinSet::new();
        watch_task.spawn(watch_connection(
            connection.address().to_string(),
            connection.watch(),
            streams,
        ));
        Self {
            connection,
            watch_task,
        }
    }

    /// - Describes the connection for the page
    ///
    /// # Returns
    /// - the address and the present state
    ///
    /// # Example
    /// - Input: a connection to `web-01` that was lost
    /// - Output: `host: "web-01"`, `state: Lost`
    pub(crate) fn describe(&self) -> ConnectionInfo {
        ConnectionInfo {
            host: self.connection.address().to_string(),
            state: self.connection.state().into(),
        }
    }
}

//////////////////////////////////////////////////////////////////////
// START LOGIN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Gives the window a connection to the address, or keeps the one it has to the same address
/// - A connection to another address is closed, with the folder that it serves
///
/// # Arguments
/// - `bridge`: the bridge, which closes the old connection
/// - `window`: the window
/// - `address`: the checked address
///
/// # Returns
/// - the connection of the window
///
/// # Example
/// - Input: `web-01`, while the window is connected to `web-02`
/// - Output: a new connection to `web-01`; the one to `web-02` closes in the background
fn sl_pick_connection(
    bridge: &Bridge,
    window: &Window,
    address: HostAddress,
) -> Arc<WindowConnection> {
    let present = window.connection();
    match present {
        Some(present) if *present.connection.address() == address => present,
        _ => {
            let connection = SshConnection::new(address, bridge.parts().ssh.clone());
            let window_connection = Arc::new(WindowConnection::new(
                connection,
                Arc::clone(&window.streams),
            ));
            if let Some(old) = window.set_connection(Some(Arc::clone(&window_connection))) {
                // The shell and the Pythons of the folder that goes end before its connection
                let left_work = window.leave_remote_folder();
                bridge.close_later(left_work, Some(old.connection.clone()));
                bridge.name_window(window);
            }
            window_connection
        }
    }
}

/// - Starts a login of the window, or says at once that its connection is already open
/// - A login that the window was leading is cancelled first, so one login runs at a time
///
/// # Arguments
/// - `bridge`: the bridge
/// - `window`: the window that called
/// - `address`: what the operator typed or picked
/// - `sink`: the stream that gets each step and question
///
/// # Errors
/// - `CallError::BadAddress` for a text that is no address, before anything starts
/// - the errors of `SshConnection::log_in`, such as `CallError::BadSettings`
///
/// # Example
/// - Input: `web-01`, with no login yet
/// - Output: the stream gets `started`, the progress, and each question, then `connected`
pub(crate) async fn start_login(
    bridge: &Bridge,
    window: &Window,
    address: &str,
    sink: StreamSink<LoginMessage>,
) -> Result<(), CallError> {
    let address = HostAddress::parse(address)?;
    window.end_login(None);
    let window_connection = sl_pick_connection(bridge, window, address);
    let connection = &window_connection.connection;
    // A cancelled login may still be ending, and only one runs at a time
    if connection.state() == SshState::LoggingIn {
        connection.close().await;
    }
    if connection.state() == SshState::Connected {
        sink.send(&LoginMessage::Connected);
    } else {
        let login = connection.log_in().await?;
        sink.send(&LoginMessage::Started {
            machine_list: login.machine_list().to_vec(),
        });
        let desk = Arc::new(QuestionDesk::default());
        let mut task = JoinSet::new();
        task.spawn(lead_login(
            login,
            sink.clone(),
            Arc::clone(&desk),
            window.label.clone(),
        ));
        window.set_login(LoginTask {
            stream_number: sink.number(),
            desk,
            task,
        });
    }
    Ok(())
}

//////////////////////////////////////////////////////////////////////
// LEAD LOGIN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Passes each step and question of a login to the page, until it is open or fails
/// - Logs the kind of each end, never the words of a server
///
/// # Arguments
/// - `login`: the login under way
/// - `sink`: the stream of the page
/// - `desk`: where the questions wait for their answers
/// - `window_label`: the window, for the log
///
/// # Example
/// - Input: a login that asks for a password
/// - Output: the page gets `secret` with a question number, and later `connected`
async fn lead_login(
    mut login: Login,
    sink: StreamSink<LoginMessage>,
    desk: Arc<QuestionDesk>,
    window_label: String,
) {
    loop {
        let message = match login.next_event().await {
            Ok(LoginEvent::Progress(progress)) => LoginMessage::Progress {
                machine_index: u32::try_from(progress.machine_index).unwrap_or(u32::MAX),
                step: progress.step.into(),
            },
            Ok(LoginEvent::HostKey(question)) => LoginMessage::HostKey {
                machine: question.machine.clone(),
                key_type: question.key_type.clone(),
                fingerprint: question.fingerprint.clone(),
                question_number: desk.add(PendingQuestion::HostKey(question)),
            },
            Ok(LoginEvent::Secret(question)) => LoginMessage::Secret {
                asker: question.asker.clone().into(),
                is_retry: question.is_retry,
                question_number: desk.add(PendingQuestion::Secret(question)),
            },
            Ok(LoginEvent::Connected) => {
                tracing::info!(window = %window_label, "login_connected");
                LoginMessage::Connected
            }
            Err(err) => {
                let error = CallError::from(err);
                tracing::warn!(window = %window_label, error = %error.log_form(), "login_failed");
                LoginMessage::Failed { error }
            }
        };
        let is_last = matches!(
            message,
            LoginMessage::Connected | LoginMessage::Failed { .. }
        );
        sink.send(&message);
        if is_last {
            break;
        }
    }
}

//////////////////////////////////////////////////////////////////////
// WATCH CONNECTION FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Tells the page each change of the state of its connection, until the connection is dropped
///
/// # Arguments
/// - `host`: the address of the server, as the operator wrote it
/// - `watch`: the changes of the state
/// - `streams`: where the notices go
///
/// # Example
/// - Input: a connection whose server stops answering
/// - Output: the page gets `connection_changed` with `lost`
async fn watch_connection(host: String, mut watch: ConnectionWatch, streams: Arc<NoticeStreams>) {
    while let Some(state) = watch.next_change().await {
        tracing::info!(host = %host, state = ?state, "connection_changed");
        streams.send(&Notice::ConnectionChanged {
            host: host.clone(),
            state: state.into(),
        });
    }
}
