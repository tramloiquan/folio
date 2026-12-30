//! streams.rs — messages that the core pushes to a window page
//! - A message goes straight into the page of its window and is kept nowhere

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    collections::BTreeMap,
    marker::PhantomData,
    sync::{Mutex, MutexGuard, PoisonError},
};

use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};

use crate::contract::Notice;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// Tauri keeps a message from 8,192 bytes on for a second call that asks for no secret, so a
/// viewer frame could take it; every message stays below that
const MAX_MESSAGE_BYTE_COUNT: usize = 8_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// One open stream, which takes messages of one kind
#[derive(Clone)]
pub(crate) struct StreamSink<Message> {
    channel: Channel<InvokeResponseBody>,
    message: PhantomData<fn(Message)>,
}

impl<Message: Serialize> StreamSink<Message> {
    /// - Binds the channel of a page to the kind of message its stream has
    ///
    /// # Arguments
    /// - `channel`: the channel that the page sent with its call
    ///
    /// # Returns
    /// - the open stream
    ///
    /// # Example
    /// - Input: the channel of a call to `notices`
    /// - Output: a stream that takes a `Notice`
    pub(crate) fn new(channel: Channel<InvokeResponseBody>) -> Self {
        Self {
            channel,
            message: PhantomData,
        }
    }

    /// - Gives the number that `close_stream` names
    ///
    /// # Returns
    /// - the number that the page gave its channel
    ///
    /// # Example
    /// - Input: a stream on `__CHANNEL__:12`
    /// - Output: `12`
    pub(crate) fn number(&self) -> u32 {
        self.channel.id()
    }

    /// - Pushes one message to the page, unless it is too long to go there directly
    ///
    /// # Arguments
    /// - `message`: the message
    ///
    /// # Returns
    /// - whether the message was handed to the page
    ///
    /// # Example
    /// - Input: `Notice::CloseRequested`
    /// - Output: `true`, and the page gets `{"kind":"close_requested"}`
    pub(crate) fn send(&self, message: &Message) -> bool {
        serde_json::to_string(message)
            .ok()
            .filter(|text| text.len() < MAX_MESSAGE_BYTE_COUNT)
            .is_some_and(|text| self.channel.send(InvokeResponseBody::Json(text)).is_ok())
    }
}

//////////////////////////////////////////////////////////////////////
// NOTICE STREAMS MANAGER
//////////////////////////////////////////////////////////////////////

/// The open streams of one window; dropping a stream closes it
#[derive(Default)]
pub(crate) struct NoticeStreams {
    sink_map: Mutex<BTreeMap<u32, StreamSink<Notice>>>,
}

impl NoticeStreams {
    /// - Opens a stream of notices
    ///
    /// # Arguments
    /// - `sink`: the stream
    ///
    /// # Example
    /// - Input: the stream of a page that just started
    /// - Output: the next notice reaches it
    pub(crate) fn add(&self, sink: StreamSink<Notice>) {
        self.lock().insert(sink.number(), sink);
    }

    /// - Closes one stream; an unknown number is a stream that is closed already
    ///
    /// # Arguments
    /// - `stream_number`: the number of the page's channel
    ///
    /// # Example
    /// - Input: `12`
    /// - Output: nothing more arrives on `__CHANNEL__:12`
    pub(crate) fn close(&self, stream_number: u32) {
        self.lock().remove(&stream_number);
    }

    /// - Closes every stream, because the page that opened them is gone
    ///
    /// # Example
    /// - Input: a window whose page was loaded again
    /// - Output: no stream is open
    pub(crate) fn close_all(&self) {
        self.lock().clear();
    }

    /// - Pushes a notice to the page
    /// - A list of paths that is too long goes out as "anything may have changed"
    ///
    /// # Arguments
    /// - `notice`: the notice
    ///
    /// # Returns
    /// - whether a page took it
    ///
    /// # Example
    /// - Input: a change of 1,000 files
    /// - Output: the page gets `folder_changed` with no list
    pub(crate) fn send(&self, notice: &Notice) -> bool {
        // Sending may take a while, so the map is free again before it starts
        let sink_list: Vec<StreamSink<Notice>> = self.lock().values().cloned().collect();
        let short_notice = match notice {
            Notice::FolderChanged { folder_number, .. } => Some(Notice::FolderChanged {
                folder_number: *folder_number,
                path_list: None,
            }),
            _ => None,
        };
        sink_list
            .iter()
            .filter(|sink| {
                sink.send(notice) || short_notice.as_ref().is_some_and(|short| sink.send(short))
            })
            .count()
            > 0
    }

    /// - Locks the map of the open streams
    ///
    /// # Returns
    /// - the map, until the guard is dropped
    ///
    /// # Example
    /// - Input: a window whose page listens
    /// - Output: a map with one stream
    fn lock(&self) -> MutexGuard<'_, BTreeMap<u32, StreamSink<Notice>>> {
        // Each change of the map is one call, so a panic elsewhere leaves it whole
        self.sink_map.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
