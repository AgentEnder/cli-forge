use std::any::Any;
use std::ops::Deref;

/// The parsed arguments of a command.
///
/// [`arg!`](crate::arg!) implements this. It is public so that a function can
/// return a definition as `Cli<impl Args>`.
pub trait Args: Sized + 'static {
    #[doc(hidden)]
    fn build(values: &mut Values) -> Self;
}

impl Args for () {
    fn build(_: &mut Values) -> Self {}
}

/// Converted values, in the order their options were declared.
#[doc(hidden)]
pub struct Values(pub(crate) std::vec::IntoIter<Box<dyn Any>>);

impl Values {
    /// Takes the next value.
    ///
    /// # Panics
    ///
    /// Panics if the stored type is not `T`, which would mean the option table
    /// and the `Args` type disagree.
    pub fn take<T: 'static>(&mut self) -> T {
        let value = self.0.next().expect("a value for every declared option");
        *value.downcast().expect("a value of the declared type")
    }
}

/// Names one field and adds it to an existing set of arguments.
#[doc(hidden)]
pub trait Field: 'static {
    const NAME: &'static str;
    type With<T: 'static, Rest: Args>: Args + Deref<Target = Rest>;
}
