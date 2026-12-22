use std::fmt::Display;
use std::marker::PhantomData;
use std::path::PathBuf;
use std::str::FromStr;

use crate::choices::Choices;
use crate::engine::{Env, Kind, Slot, Spec};

/// Declares an argument as `name: Type`.
///
/// Pass the result to [`Cli::option`](crate::Cli::option) or
/// [`Cli::positional`](crate::Cli::positional). Handlers then read it as the
/// field `args.name`. Underscores become dashes on the command line, so
/// `log_level` is typed as `--log-level`.
///
/// ```
/// use cli_forge::{arg, cli};
/// use std::path::PathBuf;
///
/// cli("copy")
///     .positional(arg!(from: PathBuf))
///     .option(arg!(dry_run: bool).alias("n"))
///     .handler(|args| println!("{} {}", args.from.display(), args.dry_run))
///     .forge_from(["a.txt", "--dry-run"])
///     .unwrap();
/// ```
#[macro_export]
macro_rules! arg {
    ($name:ident : $ty:ty) => {{
        pub struct __Field;

        const _: () = {
            pub struct With<T, Rest> {
                pub $name: T,
                __rest: Rest,
            }

            impl<T, Rest> ::core::ops::Deref for With<T, Rest> {
                type Target = Rest;

                fn deref(&self) -> &Rest {
                    &self.__rest
                }
            }

            impl<T: 'static, Rest: $crate::Args> $crate::Args for With<T, Rest> {
                fn build(values: &mut $crate::__private::Values) -> Self {
                    let __rest = Rest::build(values);
                    With {
                        $name: values.take(),
                        __rest,
                    }
                }
            }

            impl $crate::__private::Field for __Field {
                const NAME: &'static str = ::core::stringify!($name);
                type With<T: 'static, Rest: $crate::Args> = With<T, Rest>;
            }
        };

        #[allow(unused_imports)]
        use $crate::__private::{ChoiceFallback as _, FromStrFallback as _};
        $crate::__private::Probe::<__Field, $ty>::new()
            .arg()
            .__choices($crate::__private::ChoiceProbe::<$ty>::new().names())
    }};
}

type Parse<T> = Box<dyn Fn(Vec<String>) -> Result<T, String>>;
type Validate<T> = Box<dyn Fn(&T) -> Result<(), String>>;

/// One argument, built by [`arg!`](crate::arg!).
#[must_use = "pass this to `.option()` or `.positional()`"]
pub struct Arg<F, T> {
    spec: Spec,
    parse: Parse<T>,
    missing: Option<Box<dyn FnOnce() -> T>>,
    validators: Vec<Validate<T>>,
    field: PhantomData<F>,
}

impl<F: crate::args::Field, T: 'static> Arg<F, T> {
    fn new(kind: Kind, parse: Parse<T>, missing: Option<Box<dyn FnOnce() -> T>>) -> Self {
        Self {
            spec: Spec::new(F::NAME, kind),
            parse,
            missing,
            validators: Vec::new(),
            field: PhantomData,
        }
    }

    /// Describes the argument in help output.
    pub fn describe(mut self, text: impl Into<String>) -> Self {
        self.spec.description = Some(text.into());
        self
    }

    /// Adds another name for the option.
    ///
    /// A one-character alias is a short flag (`-p`) and can be grouped. A
    /// longer alias is a long flag (`--prt`), where dashes and underscores are
    /// interchangeable.
    ///
    /// # Panics
    ///
    /// Panics if the name is empty, starts with a dash or contains `=`.
    #[track_caller]
    pub fn alias(mut self, name: impl Into<String>) -> Self {
        let mut name = name.into();
        if name.chars().count() > 1 {
            name = name.replace('_', "-");
        }
        assert!(
            !name.is_empty() && !name.starts_with('-') && !name.contains('='),
            "alias `{name}` must be a name without leading dashes or `=`"
        );
        self.spec.aliases.push(name);
        self
    }

    /// Sets the value to use when the argument is absent.
    pub fn default<D: IntoDefault<T> + 'static>(mut self, value: D) -> Self {
        self.spec.default_text = Some(value.text());
        self.missing = Some(Box::new(move || value.into_default()));
        self
    }

    /// Computes the value to use when the argument is absent. Help output shows
    /// `text` in its place.
    pub fn default_with(
        mut self,
        text: impl Into<String>,
        value: impl FnOnce() -> T + 'static,
    ) -> Self {
        self.spec.default_text = Some(text.into());
        self.missing = Some(Box::new(value));
        self
    }

    /// Rejects a provided value when `check` returns an error. Defaults are not
    /// checked.
    pub fn validate<E: Display>(mut self, check: impl Fn(&T) -> Result<(), E> + 'static) -> Self {
        self.validators.push(Box::new(move |value| {
            check(value).map_err(|e| e.to_string())
        }));
        self
    }

    /// Reads the argument from an environment variable when it is not on the
    /// command line. The prefix given to [`Cli::env`](crate::Cli::env) applies.
    pub fn env(mut self, key: impl Into<String>) -> Self {
        self.spec.env = Env::Key(key.into());
        self
    }

    /// Never reads the argument from the environment.
    pub fn no_env(mut self) -> Self {
        self.spec.env = Env::Never;
        self
    }

    /// Leaves the argument out of help output.
    pub fn hide(mut self) -> Self {
        self.spec.hidden = true;
        self
    }

    #[doc(hidden)]
    pub fn __choices(mut self, names: Option<&'static [&'static str]>) -> Self {
        self.spec.choices = names;
        self
    }

    pub(crate) fn into_slot(self, positional: bool) -> Slot {
        let Self {
            mut spec,
            parse,
            missing,
            validators,
            ..
        } = self;
        spec.positional = positional;
        spec.required = missing.is_none();
        Slot {
            spec,
            convert: Box::new(move |raw| {
                let Some(raw) = raw else {
                    let value = missing.map(|make| make());
                    return Ok(value.map(|v| Box::new(v) as _));
                };
                let value = parse(raw)?;
                for check in &validators {
                    check(&value)?;
                }
                Ok(Some(Box::new(value)))
            }),
        }
    }
}

impl<F, T> Arg<F, Vec<T>> {
    /// Requires at least one value.
    pub fn required(mut self) -> Self {
        self.missing = None;
        self
    }
}

/// A value that can be passed to [`Arg::default`] for an argument of type `T`.
pub trait IntoDefault<T> {
    /// The text shown in help output.
    fn text(&self) -> String;
    /// Converts to the argument's type.
    fn into_default(self) -> T;
}

impl<T: Display> IntoDefault<T> for T {
    fn text(&self) -> String {
        self.to_string()
    }

    fn into_default(self) -> T {
        self
    }
}

impl IntoDefault<String> for &str {
    fn text(&self) -> String {
        (*self).to_owned()
    }

    fn into_default(self) -> String {
        self.to_owned()
    }
}

impl IntoDefault<PathBuf> for &str {
    fn text(&self) -> String {
        (*self).to_owned()
    }

    fn into_default(self) -> PathBuf {
        self.into()
    }
}

impl<T, D: IntoDefault<T>, const N: usize> IntoDefault<Vec<T>> for [D; N] {
    fn text(&self) -> String {
        let items: Vec<_> = self.iter().map(IntoDefault::text).collect();
        items.join(", ")
    }

    fn into_default(self) -> Vec<T> {
        self.into_iter().map(IntoDefault::into_default).collect()
    }
}

/// Picks how to parse a declared type.
///
/// `bool`, `Option<T>` and `Vec<T>` have inherent `arg` methods, which win over
/// the `FromStrFallback` trait method that handles every other type.
#[doc(hidden)]
pub struct Probe<F, T>(PhantomData<(F, T)>);

impl<F, T> Probe<F, T> {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self(PhantomData)
    }
}

fn parse_one<T: FromStr<Err: Display>>(raw: &str) -> Result<T, String> {
    raw.parse()
        .map_err(|e: T::Err| format!("invalid value \"{raw}\": {e}"))
}

fn parse_last<T: FromStr<Err: Display>>(raw: Vec<String>) -> Result<T, String> {
    parse_one(raw.last().map_or("", String::as_str))
}

impl<F: crate::args::Field> Probe<F, bool> {
    pub fn arg(self) -> Arg<F, bool> {
        Arg::new(Kind::Flag, Box::new(parse_last), Some(Box::new(|| false)))
    }
}

impl<F: crate::args::Field, T: FromStr<Err: Display> + 'static> Probe<F, Option<T>> {
    pub fn arg(self) -> Arg<F, Option<T>> {
        Arg::new(
            Kind::One,
            Box::new(|raw| parse_last(raw).map(Some)),
            Some(Box::new(|| None)),
        )
    }
}

impl<F: crate::args::Field, T: FromStr<Err: Display> + 'static> Probe<F, Vec<T>> {
    pub fn arg(self) -> Arg<F, Vec<T>> {
        Arg::new(
            Kind::Many,
            Box::new(|raw| raw.iter().map(|r| parse_one(r)).collect()),
            Some(Box::new(Vec::new)),
        )
    }
}

#[doc(hidden)]
pub trait FromStrFallback<F, T> {
    fn arg(self) -> Arg<F, T>
    where
        T: FromStr<Err: Display> + 'static;
}

impl<F: crate::args::Field, T> FromStrFallback<F, T> for Probe<F, T> {
    fn arg(self) -> Arg<F, T>
    where
        T: FromStr<Err: Display> + 'static,
    {
        Arg::new(Kind::One, Box::new(parse_last), None)
    }
}

/// Finds the names of a [`Choices`] type, using the same method priority as
/// [`Probe`].
#[doc(hidden)]
pub struct ChoiceProbe<T>(PhantomData<T>);

impl<T> ChoiceProbe<T> {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self(PhantomData)
    }
}

impl<T: Choices> ChoiceProbe<T> {
    pub fn names(self) -> Option<&'static [&'static str]> {
        Some(T::NAMES)
    }
}

impl<T: Choices> ChoiceProbe<Option<T>> {
    pub fn names(self) -> Option<&'static [&'static str]> {
        Some(T::NAMES)
    }
}

impl<T: Choices> ChoiceProbe<Vec<T>> {
    pub fn names(self) -> Option<&'static [&'static str]> {
        Some(T::NAMES)
    }
}

#[doc(hidden)]
pub trait ChoiceFallback {
    fn names(self) -> Option<&'static [&'static str]>;
}

impl<T> ChoiceFallback for ChoiceProbe<T> {
    fn names(self) -> Option<&'static [&'static str]> {
        None
    }
}
