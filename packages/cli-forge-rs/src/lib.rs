//! A CLI builder with chained definitions and fully typed arguments.
//!
//! ```
//! use cli_forge::{arg, cli};
//!
//! let app = cli("my-app")
//!     .option(arg!(verbose: bool).alias("v").describe("Print more"))
//!     .command("serve", |c| {
//!         c.describe("Start the server")
//!             .option(arg!(port: u16).default(3000))
//!             .option(arg!(host: Option<String>))
//!             .handler(|args| {
//!                 let port: u16 = args.port;
//!                 let host: &Option<String> = &args.host;
//!                 println!("{port} {host:?} {}", args.verbose);
//!             })
//!     });
//!
//! app.forge_from(["serve", "--port", "8080", "-v"]).unwrap();
//! ```
//!
//! # The declared type is the type you read
//!
//! | Declaration         | On the command line | When absent               |
//! | ------------------- | ------------------- | ------------------------- |
//! | `port: u16`         | takes a value       | an error, or `.default()` |
//! | `host: Option<T>`   | takes a value       | `None`                    |
//! | `verbose: bool`     | a flag              | `false`                   |
//! | `files: Vec<T>`     | takes many values   | an empty `Vec`            |
//!
//! `T` is any type that implements [`FromStr`](std::str::FromStr).
//!
//! # Subcommands see the options declared before them
//!
//! A subcommand inherits every option its parent declared before the
//! [`command`](Cli::command) call. Options declared after it belong to the
//! parent alone.

mod arg;
mod args;
mod choices;
mod cli;
mod engine;
mod error;
mod help;
mod suggest;

pub use arg::{Arg, IntoDefault};
pub use args::Args;
pub use choices::{ChoiceError, Choices};
pub use cli::{Cli, HandlerResult, Outcome, cli};
pub use error::{Error, UsageError};

#[doc(hidden)]
pub mod __private {
    pub use crate::arg::{ChoiceFallback, ChoiceProbe, FromStrFallback, Probe};
    pub use crate::args::{Field, Values};
}

#[cfg(doctest)]
#[doc = include_str!("../README.md")]
struct Readme;
