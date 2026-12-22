use std::fmt;

/// A type with a fixed set of names. Declare one with
/// [`choices!`](crate::choices!).
pub trait Choices {
    /// Every accepted name, in declaration order.
    const NAMES: &'static [&'static str];
}

/// The error for a name that is not one of the choices.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChoiceError(#[doc(hidden)] pub &'static [&'static str]);

impl fmt::Display for ChoiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "expected one of {}", self.0.join(", "))
    }
}

impl std::error::Error for ChoiceError {}

/// Declares an enum whose variants are the accepted values of an argument.
///
/// Help output lists the names, and handlers can match on the enum.
///
/// ```
/// use cli_forge::{arg, choices, cli};
///
/// choices! {
///     #[derive(Debug, Clone, Copy, PartialEq)]
///     enum Target { Dev => "dev", Prod => "prod" }
/// }
///
/// cli("deploy")
///     .option(arg!(target: Target).default(Target::Dev))
///     .handler(|args| match args.target {
///         Target::Dev => println!("careful"),
///         Target::Prod => println!("very careful"),
///     })
///     .forge_from(["--target", "prod"])
///     .unwrap();
/// ```
#[macro_export]
macro_rules! choices {
    (
        $(#[$meta:meta])*
        $vis:vis enum $name:ident {
            $($(#[$variant_meta:meta])* $variant:ident => $text:literal),+ $(,)?
        }
    ) => {
        $(#[$meta])*
        $vis enum $name { $($(#[$variant_meta])* $variant),+ }

        impl $crate::Choices for $name {
            const NAMES: &'static [&'static str] = &[$($text),+];
        }

        impl ::core::str::FromStr for $name {
            type Err = $crate::ChoiceError;

            fn from_str(text: &str) -> ::core::result::Result<Self, Self::Err> {
                match text {
                    $($text => Ok(Self::$variant),)+
                    _ => Err($crate::ChoiceError(<Self as $crate::Choices>::NAMES)),
                }
            }
        }

        impl ::core::fmt::Display for $name {
            fn fmt(&self, f: &mut ::core::fmt::Formatter<'_>) -> ::core::fmt::Result {
                f.write_str(match self { $(Self::$variant => $text),+ })
            }
        }
    };
}
