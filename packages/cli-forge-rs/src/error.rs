use std::fmt;

/// One problem with the arguments a user typed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum UsageError {
    /// A flag that no option in scope declares.
    UnknownOption {
        /// The flag as reported, such as `--prot` or `-x`.
        flag: String,
        /// The short-flag group the flag came from, such as `-vx`.
        group: Option<String>,
        /// The closest declared flag.
        suggestion: Option<String>,
    },
    /// A value that no positional accepts.
    UnknownArgument(String),
    /// A word that is not one of the subcommands.
    UnknownCommand {
        /// The word.
        name: String,
        /// The closest declared command.
        suggestion: Option<String>,
    },
    /// A command that only groups subcommands was run without one.
    MissingCommand,
    /// An option that takes a value was given none.
    MissingValue(String),
    /// A required argument is absent.
    MissingRequired(String),
    /// A value failed to parse or validate.
    InvalidValue {
        /// The argument as typed, such as `--port`.
        name: String,
        /// What is wrong with the value.
        reason: String,
    },
    /// A parent option was given to a subcommand that does not inherit it.
    NotInherited {
        /// The option.
        flag: String,
        /// The subcommand.
        command: String,
    },
    /// An argument is not valid UTF-8. The text is a lossy copy.
    NotUnicode(String),
}

impl fmt::Display for UsageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let suggest = |f: &mut fmt::Formatter<'_>, suggestion: &Option<String>| match suggestion {
            Some(s) => write!(f, ". Did you mean {s}?"),
            None => Ok(()),
        };
        match self {
            Self::UnknownOption {
                flag,
                group,
                suggestion,
            } => {
                write!(f, "Unknown option: {flag}")?;
                if let Some(group) = group {
                    write!(f, " (in {group})")?;
                }
                suggest(f, suggestion)
            }
            Self::UnknownArgument(value) => write!(f, "Unknown argument: {value}"),
            Self::UnknownCommand { name, suggestion } => {
                write!(f, "Unknown command: {name}")?;
                suggest(f, suggestion)
            }
            Self::MissingCommand => f.write_str("A command is required"),
            Self::MissingValue(name) => write!(f, "Expected a value for {name}"),
            Self::MissingRequired(name) => write!(f, "Missing required argument: {name}"),
            Self::InvalidValue { name, reason } => write!(f, "{name}: {reason}"),
            Self::NotInherited { flag, command } => {
                write!(f, "{flag} cannot be used with the {command} command")
            }
            Self::NotUnicode(text) => write!(f, "Argument is not valid UTF-8: {text}"),
        }
    }
}

impl std::error::Error for UsageError {}

/// Why a run failed.
#[derive(Debug)]
#[non_exhaustive]
pub enum Error {
    /// The arguments were wrong. Holds every problem found.
    Usage(Vec<UsageError>),
    /// The handler returned an error.
    Handler(Box<dyn std::error::Error>),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Usage(errors) => {
                let lines: Vec<_> = errors.iter().map(ToString::to_string).collect();
                f.write_str(&lines.join("\n"))
            }
            Self::Handler(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for Error {}
