//! typescript.rs — writes the contract as the TypeScript file of the front end
//! - Every type that a call uses is found by following the types of the contract table

//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

use std::{
    any::TypeId,
    collections::{BTreeMap, HashSet},
};

use ts_rs::{Config, TS, TypeVisitor};

use settings::{MAX_FONT_SIZE, MIN_FONT_SIZE};
use shells::MAX_KEY_BYTE_COUNT;

use crate::{
    call_error::CallError,
    contract::{
        CHANNEL_HEADER, MAX_UNCONFIRMED_OUTPUT_COUNT, SECRET_GLOBAL, SECRET_HEADER, describe_calls,
    },
};

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/// First lines of the file
const FILE_HEAD: &str = "\
// The contract with the core, made from core/bridge/src/contract.rs. Do not edit.
// Make it again, in core/: cargo run -p bridge --example write_contract
";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/// Collects the parts of the file while the contract table is read
pub(crate) struct ContractWriter {
    config: Config,
    /// Each named type with its text, sorted by name
    type_map: BTreeMap<String, String>,
    /// The types that were followed already
    visited_set: HashSet<TypeId>,
    request_text: String,
    payload_text: String,
    stream_text: String,
}

impl ContractWriter {
    /// - Adds one request and every type it uses
    ///
    /// # Arguments
    /// - `name`: the name of the request
    /// - `doc`: what it does
    /// - `sent_kind`: the kind of payload that goes with the call
    /// - `returned_kind`: the kind of payload that comes back
    ///
    /// # Example
    /// - Input: `open_file`, which takes `EntryArgs` and gives `DocumentHead` and a text
    /// - Output: one line in `RequestMap`, one in `REQUEST_PAYLOAD`, and the two types
    pub(crate) fn add_request<Args: TS + 'static, Answer: TS + 'static>(
        &mut self,
        name: &str,
        doc: &str,
        sent_kind: &str,
        returned_kind: &str,
    ) {
        let (args, answer) = (Args::name(&self.config), Answer::name(&self.config));
        self.request_text.push_str(&format!(
            "  /**{doc} */\n  {name}: {{ args: {args}; answer: {answer} }};\n"
        ));
        self.payload_text.push_str(&format!(
            "  {name}: {{ sends: \"{sent_kind}\", returns: \"{returned_kind}\" }},\n"
        ));
        self.visit::<Args>();
        self.visit::<Answer>();
    }

    /// - Adds one stream and every type it uses
    ///
    /// # Arguments
    /// - `name`: the name of the stream
    /// - `doc`: what it carries
    ///
    /// # Example
    /// - Input: `notices`, whose messages are a `Notice`
    /// - Output: one line in `StreamMap`, and the type `Notice`
    pub(crate) fn add_stream<Args: TS + 'static, Message: TS + 'static>(
        &mut self,
        name: &str,
        doc: &str,
    ) {
        let (args, message) = (Args::name(&self.config), Message::name(&self.config));
        self.stream_text.push_str(&format!(
            "  /**{doc} */\n  {name}: {{ args: {args}; message: {message} }};\n"
        ));
        self.visit::<Args>();
        self.visit::<Message>();
    }
}

impl TypeVisitor for ContractWriter {
    /// - Adds a type and the types inside it, each one once
    /// - A type with no declaration of its own, such as a text or a list, only leads to others
    ///
    /// # Example
    /// - Input: `WindowStart`
    /// - Output: `WindowStart`, `OpenedFolder`, and `RecentFolder`
    fn visit<T: TS + 'static + ?Sized>(&mut self) {
        // Each type is followed once, since the JSON of an output holds values of its own type
        if self.visited_set.insert(TypeId::of::<T>()) {
            let name = T::name(&self.config);
            if T::output_path().is_some() {
                let doc = T::docs().unwrap_or_default();
                let text = format!("{doc}export {}\n", T::decl(&self.config));
                self.type_map.insert(name, text);
            }
            T::visit_dependencies(self);
            T::visit_generics(self);
        }
    }
}

//////////////////////////////////////////////////////////////////////
// CONTRACT TYPESCRIPT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/// - Writes the whole contract as one TypeScript file, the same on every run
///
/// # Returns
/// - the content of `web/src/bridge_client/contract.ts`
///
/// # Example
/// - Input: `contract_typescript()`
/// - Output: a text that holds `export interface RequestMap {`
pub fn contract_typescript() -> String {
    let mut writer = ContractWriter {
        // Every count stays far below the limit up to which a JavaScript number is exact
        config: Config::new().with_large_int("number"),
        visited_set: HashSet::new(),
        type_map: BTreeMap::new(),
        request_text: String::new(),
        payload_text: String::new(),
        stream_text: String::new(),
    };
    describe_calls(&mut writer);
    writer.visit::<CallError>();
    let type_text: Vec<String> = writer.type_map.into_values().collect();
    let text = format!(
        "{FILE_HEAD}
/** Where the window page finds its secret, once. */
export const SECRET_GLOBAL = \"{SECRET_GLOBAL}\";

/** Header that carries the secret, on every call. */
export const SECRET_HEADER = \"{SECRET_HEADER}\";

/** Header that carries the channel, on a call that opens a stream. */
export const CHANNEL_HEADER = \"{CHANNEL_HEADER}\";

/** The most bytes that one `send_terminal_keys` takes, so a longer paste is cut. */
export const MAX_KEY_BYTE_COUNT = {MAX_KEY_BYTE_COUNT};

/** Messages of terminal output that the core pushes before the page confirms one. */
export const MAX_UNCONFIRMED_OUTPUT_COUNT = {MAX_UNCONFIRMED_OUTPUT_COUNT};

/** The smallest font size that `set_font_size` takes, in px. */
export const MIN_FONT_SIZE = {MIN_FONT_SIZE};

/** The largest font size that `set_font_size` takes, in px. */
export const MAX_FONT_SIZE = {MAX_FONT_SIZE};

/** The payload that each request sends and returns. */
export const REQUEST_PAYLOAD = {{
{}}} as const;

/** Each request with its arguments and its answer. */
export interface RequestMap {{
{}}}

/** Each stream with its arguments and its messages. */
export interface StreamMap {{
{}}}

{}",
        writer.payload_text,
        writer.request_text,
        writer.stream_text,
        type_text.join("\n"),
    );
    // The library leaves a space before each line break, which a check of the commit refuses
    text.lines()
        .map(|line| format!("{}\n", line.trim_end()))
        .collect()
}
