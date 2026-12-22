use std::any::Any;
use std::io::{ErrorKind, Write as _};
use std::marker::PhantomData;
use std::process::ExitCode;

use crate::arg::Arg;
use crate::args::{Args, Field, Values};
use crate::engine::{Kind, Parser, Slot, Spec, Stop, split_list};
use crate::error::{Error, UsageError};
use crate::help;

type Handler = Box<dyn FnOnce(Values) -> Result<(), Box<dyn std::error::Error>>>;

pub(crate) struct Command {
    pub name: String,
    /// How many of the parent's options the command can see.
    inherited: usize,
    build: Box<dyn FnOnce(Core) -> Core>,
}

/// A definition with its `Args` type erased.
#[derive(Default)]
pub(crate) struct Core {
    /// The words that lead here, starting with the program name.
    pub path: Vec<String>,
    pub description: Option<String>,
    pub version: Option<String>,
    env_prefix: Option<String>,
    pub slots: Vec<Slot>,
    pub commands: Vec<Command>,
    handler: Option<Handler>,
}

impl Core {
    /// Builds the command at `index`, moving the inherited options into it.
    fn descend(mut self, index: usize) -> Self {
        let command = self.commands.swap_remove(index);
        self.slots.truncate(command.inherited);
        self.path.push(command.name);
        (command.build)(Self {
            path: self.path,
            version: self.version,
            env_prefix: self.env_prefix,
            slots: self.slots,
            ..Self::default()
        })
    }

    /// Builds every subcommand for inspection. Their options cannot be parsed.
    pub fn take_children(&mut self) -> Vec<Self> {
        let commands = std::mem::take(&mut self.commands);
        let inspect = |command: Command| {
            let slots = self.slots[..command.inherited].iter().map(|slot| Slot {
                spec: slot.spec.clone(),
                convert: Box::new(|_| Ok(None)),
            });
            let mut path = self.path.clone();
            path.push(command.name);
            (command.build)(Self {
                path,
                slots: slots.collect(),
                ..Self::default()
            })
        };
        commands.into_iter().map(inspect).collect()
    }

    fn verify(mut self) {
        self.take_children().into_iter().for_each(Self::verify);
    }

    fn parse(
        mut self,
        argv: Vec<String>,
        env: &dyn Fn(&str) -> Option<String>,
    ) -> Result<Outcome, Error> {
        let mut parser = Parser::new(argv);
        loop {
            let specs: Vec<&Spec> = self.slots.iter().map(|s| &s.spec).collect();
            let commands: Vec<&str> = self.commands.iter().map(|c| c.name.as_str()).collect();
            let Stop::Command(index) =
                parser.parse_level(&specs, &commands, self.version.is_some())
            else {
                break;
            };
            let command = &self.commands[index];
            for (i, spec) in specs.iter().enumerate().skip(command.inherited) {
                if parser.raw[i].is_some() {
                    parser.errors.push(UsageError::NotInherited {
                        flag: spec.display(),
                        command: command.name.clone(),
                    });
                }
            }
            parser.raw.truncate(command.inherited);
            self = self.descend(index);
        }

        if parser.help {
            return Ok(Outcome::Help(help::render(self)));
        }
        if parser.version
            && let Some(version) = self.version
        {
            return Ok(Outcome::Version(version));
        }
        let mut errors = parser.errors;
        let Some(handler) = self.handler else {
            if errors.is_empty() {
                errors.push(UsageError::MissingCommand);
            }
            return Err(Error::Usage(errors));
        };
        let values = convert(
            self.slots,
            parser.raw,
            self.env_prefix.as_deref(),
            env,
            &mut errors,
        );
        if !errors.is_empty() {
            return Err(Error::Usage(errors));
        }
        handler(Values(values.into_iter())).map_err(Error::Handler)?;
        Ok(Outcome::Ran)
    }
}

/// Converts every option to its declared type, collecting all errors. The
/// values line up with the options only when there are no errors.
fn convert(
    slots: Vec<Slot>,
    raw: Vec<Option<Vec<String>>>,
    env_prefix: Option<&str>,
    env: &dyn Fn(&str) -> Option<String>,
    errors: &mut Vec<UsageError>,
) -> Vec<Box<dyn Any>> {
    let mut values = Vec::with_capacity(slots.len());
    for (Slot { spec, convert }, raw) in slots.into_iter().zip(raw) {
        // An option given without a value was already reported.
        if raw.as_ref().is_some_and(Vec::is_empty) {
            continue;
        }
        let mut name = spec.display();
        let raw = raw.or_else(|| {
            let key = spec.env_key(env_prefix)?;
            let value = env(&key).filter(|v| !v.is_empty())?;
            name = key;
            Some(match (spec.kind, value.as_str()) {
                (Kind::Many, _) => split_list(&value),
                (Kind::Flag, "1") => vec!["true".to_owned()],
                (Kind::Flag, "0") => vec!["false".to_owned()],
                _ => vec![value],
            })
        });
        match convert(raw) {
            Ok(Some(value)) => values.push(value),
            Ok(None) => errors.push(UsageError::MissingRequired(name)),
            Err(reason) => errors.push(UsageError::InvalidValue { name, reason }),
        }
    }
    values
}

/// What a successful run did.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum Outcome {
    /// A handler ran.
    Ran,
    /// The user asked for help. Holds the text to print.
    Help(String),
    /// The user asked for the version. Holds the text to print.
    Version(String),
}

/// What a handler may return: nothing, or a `Result` with any error type.
pub trait HandlerResult {
    #[doc(hidden)]
    fn into_result(self) -> Result<(), Box<dyn std::error::Error>>;
}

impl HandlerResult for () {
    fn into_result(self) -> Result<(), Box<dyn std::error::Error>> {
        Ok(())
    }
}

impl<E: Into<Box<dyn std::error::Error>>> HandlerResult for Result<(), E> {
    fn into_result(self) -> Result<(), Box<dyn std::error::Error>> {
        self.map_err(Into::into)
    }
}

/// Starts a definition.
pub fn cli(name: impl Into<String>) -> Cli<()> {
    Cli::from_core(Core {
        path: vec![name.into()],
        ..Core::default()
    })
}

/// A command and everything declared on it so far.
///
/// `A` grows with each [`option`](Self::option) and
/// [`positional`](Self::positional) call, and is what
/// [`handler`](Self::handler) receives.
#[must_use = "a definition does nothing until `.forge()` is called"]
pub struct Cli<A> {
    core: Core,
    args: PhantomData<fn() -> A>,
}

impl<A: Args> Cli<A> {
    fn from_core(core: Core) -> Self {
        Self {
            core,
            args: PhantomData,
        }
    }

    /// Describes the command in help output.
    pub fn describe(mut self, text: impl Into<String>) -> Self {
        self.core.description = Some(text.into());
        self
    }

    /// Sets the version and enables `--version`.
    pub fn version(mut self, version: impl Into<String>) -> Self {
        self.core.version = Some(version.into());
        self
    }

    /// Reads absent arguments from environment variables named
    /// `PREFIX_OPTION_NAME`. An empty prefix gives `OPTION_NAME`. Subcommands
    /// inherit the setting.
    pub fn env(mut self, prefix: impl Into<String>) -> Self {
        self.core.env_prefix = Some(prefix.into());
        self
    }

    /// Adds an option, typed on the command line as `--name`.
    ///
    /// # Panics
    ///
    /// Panics if a name or alias is already taken by this command or by an
    /// option it inherits.
    #[track_caller]
    pub fn option<F: Field, T: 'static>(self, arg: Arg<F, T>) -> Cli<F::With<T, A>> {
        self.add(arg.into_slot(false))
    }

    /// Adds an argument that is read by position. It can also be given as
    /// `--name`.
    ///
    /// # Panics
    ///
    /// Panics under the same conditions as [`option`](Self::option).
    #[track_caller]
    pub fn positional<F: Field, T: 'static>(self, arg: Arg<F, T>) -> Cli<F::With<T, A>> {
        self.add(arg.into_slot(true))
    }

    #[track_caller]
    fn add<B: Args>(mut self, slot: Slot) -> Cli<B> {
        for name in std::iter::once(&slot.spec.name).chain(&slot.spec.aliases) {
            let taken = self.core.slots.iter().any(|s| s.spec.answers_to(name));
            assert!(
                !taken,
                "`{name}` is already declared on `{}`",
                self.core.path.join(" ")
            );
        }
        self.core.slots.push(slot);
        Cli::from_core(self.core)
    }

    /// Adds a subcommand.
    ///
    /// `build` receives a definition that already holds every option declared
    /// so far on this command. It runs only when the subcommand is used or
    /// listed in help output.
    ///
    /// # Panics
    ///
    /// Panics if the name is already taken.
    #[track_caller]
    pub fn command<B: Args>(
        mut self,
        name: impl Into<String>,
        build: impl FnOnce(Cli<A>) -> Cli<B> + 'static,
    ) -> Self {
        let name = name.into();
        let taken = self.core.commands.iter().any(|c| c.name == name);
        assert!(!taken, "command `{name}` is already declared");
        self.core.commands.push(Command {
            name,
            inherited: self.core.slots.len(),
            build: Box::new(|core| build(Cli::from_core(core)).core),
        });
        self
    }

    /// Sets the code to run. Call it after declaring the options it reads.
    pub fn handler<R: HandlerResult>(mut self, run: impl FnOnce(&A) -> R + 'static) -> Cli<A> {
        self.core.handler = Some(Box::new(move |mut values| {
            let args = A::build(&mut values);
            run(&args).into_result()
        }));
        self
    }

    /// Runs with the process arguments and environment.
    ///
    /// Prints help, the version or errors, and returns the exit code: 0 for
    /// success, 1 when the handler fails and 2 when the arguments are wrong.
    #[must_use = "return the exit code from `main`"]
    pub fn forge(self) -> ExitCode {
        let name = self.core.path.join(" ");
        let argv: Result<Vec<_>, _> = std::env::args_os()
            .skip(1)
            .map(|arg| {
                arg.into_string()
                    .map_err(|arg| UsageError::NotUnicode(arg.to_string_lossy().into_owned()))
            })
            .collect();
        let result = argv
            .map_err(|error| Error::Usage(vec![error]))
            .and_then(|argv| self.forge_from(argv));
        match result {
            Ok(Outcome::Ran) => ExitCode::SUCCESS,
            Ok(Outcome::Help(text) | Outcome::Version(text)) => {
                match writeln!(std::io::stdout(), "{text}") {
                    Err(error) if error.kind() != ErrorKind::BrokenPipe => ExitCode::FAILURE,
                    _ => ExitCode::SUCCESS,
                }
            }
            Err(error @ Error::Usage(_)) => {
                eprintln!("{error}\n\nRun `{name} --help` for usage");
                ExitCode::from(2)
            }
            Err(error @ Error::Handler(_)) => {
                eprintln!("{error}");
                ExitCode::FAILURE
            }
        }
    }

    /// Runs with the given arguments and prints nothing itself. The list must
    /// not include the program name.
    ///
    /// # Errors
    ///
    /// Returns every problem with the arguments, or the handler's error.
    pub fn forge_from<S: Into<String>>(
        self,
        argv: impl IntoIterator<Item = S>,
    ) -> Result<Outcome, Error> {
        self.forge_with(argv, |key| std::env::var(key).ok())
    }

    /// Runs with the given arguments and environment lookup.
    ///
    /// # Errors
    ///
    /// Returns every problem with the arguments, or the handler's error.
    pub fn forge_with<S: Into<String>>(
        self,
        argv: impl IntoIterator<Item = S>,
        env: impl Fn(&str) -> Option<String>,
    ) -> Result<Outcome, Error> {
        self.core
            .parse(argv.into_iter().map(Into::into).collect(), &env)
    }

    /// Builds every subcommand so that a duplicate name panics now. Call it
    /// from a test, because subcommands are otherwise built only when used.
    pub fn verify(self) {
        self.core.verify();
    }
}
