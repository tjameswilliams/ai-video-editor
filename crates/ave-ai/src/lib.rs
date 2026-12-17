//! Talks to AI models, and has them write graphics.

mod agent;
mod anthropic;
mod ask;
mod author;
mod chat;
mod connect;
mod embed;
mod keys;
mod listen;
mod message;
mod responses;
mod settings;

pub use agent::{
    Agent, AgentError, Asked, Document, Entry, Event, Output, Summary, Tools, summarize, tokens_of,
};
pub use ask::{Cancel, Error, Partial, Request, Tool, ask};
pub use author::{Access, Doing, Job, Stage, WriteError, write_graphic};
pub use connect::{Offer, advice, models, try_out};
pub use embed::embed;
pub use keys::{Keychain, Keys, MemoryKeys};
pub use listen::listen;
pub use message::{Answer, Ending, Message, Part, Picture, ToolCall, ToolResult, tokens_in};
pub use settings::{Model, NO_ADDRESS, NameError, Protocol, Settings, is_address};
