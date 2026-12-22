//! The untyped half of the crate. It turns tokens into raw strings per option
//! and knows nothing about the `Args` types built on top.

use std::any::Any;
use std::collections::VecDeque;

use crate::error::UsageError;
use crate::suggest::closest;

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Kind {
    Flag,
    One,
    Many,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Env {
    /// Read when the command enables the environment.
    Inherit,
    Key(String),
    Never,
}

#[derive(Debug, Clone)]
pub(crate) struct Spec {
    /// The name in dashed form, such as `log-level`.
    pub name: String,
    pub kind: Kind,
    pub aliases: Vec<String>,
    pub description: Option<String>,
    pub default_text: Option<String>,
    pub choices: Option<&'static [&'static str]>,
    pub env: Env,
    pub positional: bool,
    pub required: bool,
    pub hidden: bool,
}

impl Spec {
    pub fn new(field: &str, kind: Kind) -> Self {
        let name = field.trim_start_matches("r#").trim_start_matches('_');
        Self {
            name: name.replace('_', "-"),
            kind,
            aliases: Vec::new(),
            description: None,
            default_text: None,
            choices: None,
            env: Env::Inherit,
            positional: false,
            required: false,
            hidden: false,
        }
    }

    pub fn answers_to(&self, name: &str) -> bool {
        self.name == name || self.aliases.iter().any(|a| a == name)
    }

    /// The argument as a user would type it.
    pub fn display(&self) -> String {
        if self.positional {
            format!("<{}>", self.name)
        } else {
            flag(&self.name)
        }
    }

    pub fn env_key(&self, prefix: Option<&str>) -> Option<String> {
        let key = match (&self.env, prefix) {
            (Env::Never, _) | (Env::Inherit, None) => return None,
            (Env::Key(key), _) => key,
            (Env::Inherit, Some(_)) => &self.name,
        };
        let key = key.replace('-', "_").to_uppercase();
        Some(match prefix.map(|p| p.trim_end_matches('_')) {
            None | Some("") => key,
            Some(prefix) => format!("{prefix}_{key}"),
        })
    }
}

pub(crate) fn flag(name: &str) -> String {
    let dashes = if name.chars().count() == 1 { "-" } else { "--" };
    format!("{dashes}{name}")
}

/// Turns raw text into the declared type. `Ok(None)` means a required value is
/// absent.
pub(crate) type Convert =
    Box<dyn FnOnce(Option<Vec<String>>) -> Result<Option<Box<dyn Any>>, String>>;

pub(crate) struct Slot {
    pub spec: Spec,
    pub convert: Convert,
}

/// What stopped [`Parser::parse_level`].
#[derive(Debug, PartialEq)]
pub(crate) enum Stop {
    /// The index of the subcommand to continue with.
    Command(usize),
    End,
}

/// Parser state shared by every level of one command line.
pub(crate) struct Parser {
    tokens: VecDeque<String>,
    /// Raw text per option, aligned with the option table.
    pub raw: Vec<Option<Vec<String>>>,
    pub errors: Vec<UsageError>,
    pub help: bool,
    pub version: bool,
    /// Set after `--`, when every token is a positional value.
    literal: bool,
}

struct Flag<'a> {
    spec: usize,
    /// The flag as typed, without any `=value`.
    typed: &'a str,
    attached: Option<String>,
    negated: bool,
}

impl Parser {
    pub fn new(argv: impl IntoIterator<Item = String>) -> Self {
        Self {
            tokens: argv.into_iter().collect(),
            raw: Vec::new(),
            errors: Vec::new(),
            help: false,
            version: false,
            literal: false,
        }
    }

    /// Reads tokens until a subcommand or the end of the input.
    pub fn parse_level(&mut self, specs: &[&Spec], commands: &[&str], has_version: bool) -> Stop {
        self.raw.resize(specs.len(), None);
        while let Some(token) = self.tokens.pop_front() {
            if !self.literal && token == "--" {
                self.literal = true;
            } else if self.literal || !is_flag(&token, specs) {
                if !self.literal
                    && let Some(index) = commands.iter().position(|c| *c == token)
                {
                    return Stop::Command(index);
                }
                self.positional(token, specs, commands);
            } else if token.starts_with("--") {
                self.long(&token, specs, has_version);
            } else {
                self.short(&token, specs);
            }
        }
        Stop::End
    }

    fn positional(&mut self, token: String, specs: &[&Spec], commands: &[&str]) {
        let open = specs.iter().enumerate().position(|(i, spec)| {
            spec.positional && (self.raw[i].is_none() || spec.kind == Kind::Many)
        });
        let Some(index) = open else {
            if commands.is_empty() || self.literal {
                self.errors.push(UsageError::UnknownArgument(token));
                return;
            }
            let suggestion = closest(&token, commands.iter().copied()).map(str::to_owned);
            self.errors.push(UsageError::UnknownCommand {
                name: token,
                suggestion,
            });
            // The words after an unknown command belong to it.
            self.skip_values(specs);
            return;
        };
        let values = if specs[index].kind == Kind::Many && !self.literal {
            split_list(&token)
        } else {
            vec![token]
        };
        self.raw[index].get_or_insert_default().extend(values);
    }

    fn long(&mut self, token: &str, specs: &[&Spec], has_version: bool) {
        let (typed, attached) = split_value(token);
        let name = typed[2..].replace('_', "-");
        let find = |name: &str| specs.iter().position(|s| s.answers_to(name));

        let negated = || {
            let index = find(name.strip_prefix("no-")?)?;
            (specs[index].kind == Kind::Flag).then_some(index)
        };
        if let Some(spec) = find(&name) {
            self.apply(
                specs,
                Flag {
                    spec,
                    typed,
                    attached,
                    negated: false,
                },
            );
        } else if let Some(spec) = negated() {
            self.apply(
                specs,
                Flag {
                    spec,
                    typed,
                    attached,
                    negated: true,
                },
            );
        } else if name == "help" {
            self.help = true;
        } else if name == "version" && has_version {
            self.version = true;
        } else {
            self.unknown(typed, None, specs);
            if attached.is_none() {
                self.skip_values(specs);
            }
        }
    }

    /// Reads a short flag or a group such as `-vp8080`.
    ///
    /// The first member that takes a value ends the group, and the rest of the
    /// token is its value.
    fn short(&mut self, token: &str, specs: &[&Spec]) {
        let (typed, attached) = split_value(token);
        let find = |c: char| {
            let name = c.to_string();
            specs.iter().position(|s| s.answers_to(&name))
        };
        let members: Vec<(usize, char)> = typed.char_indices().skip(1).collect();
        if members.iter().all(|(_, c)| find(*c).is_none() && *c != 'h') {
            self.unknown(typed, None, specs);
            if attached.is_none() {
                self.skip_values(specs);
            }
            return;
        }
        for (position, (offset, c)) in members.iter().enumerate() {
            let rest = offset + c.len_utf8();
            let last = position + 1 == members.len();
            let member = format!("-{c}");
            match find(*c) {
                Some(spec) if specs[spec].kind != Kind::Flag => {
                    // Slicing the whole token keeps any `=` inside the value.
                    let attached = if last {
                        attached
                    } else {
                        Some(token[rest..].to_owned())
                    };
                    self.apply(
                        specs,
                        Flag {
                            spec,
                            typed: &member,
                            attached,
                            negated: false,
                        },
                    );
                    return;
                }
                Some(spec) => {
                    let attached = attached.clone().filter(|_| last);
                    // Only the last member may read the next token.
                    if last {
                        self.apply(
                            specs,
                            Flag {
                                spec,
                                typed: &member,
                                attached,
                                negated: false,
                            },
                        );
                    } else {
                        self.raw[spec] = Some(vec!["true".to_owned()]);
                    }
                }
                None if *c == 'h' => self.help = true,
                None => self.unknown(&member, Some(typed), specs),
            }
        }
    }

    fn apply(&mut self, specs: &[&Spec], flag: Flag) {
        let Flag {
            spec: index,
            typed,
            attached,
            negated,
        } = flag;
        let missing = |parser: &mut Self| {
            parser
                .errors
                .push(UsageError::MissingValue(typed.to_owned()));
            // An empty value stops a second report that the option is missing.
            parser.raw[index].get_or_insert_default();
        };
        match specs[index].kind {
            Kind::Flag => {
                let value = attached
                    .filter(|v| !v.is_empty())
                    .or_else(|| {
                        self.tokens
                            .pop_front_if(|t| matches!(t.as_str(), "true" | "false"))
                    })
                    .unwrap_or_else(|| "true".to_owned());
                let value = match (negated, value.as_str()) {
                    (true, "true") => "false".to_owned(),
                    (true, "false") => "true".to_owned(),
                    _ => value,
                };
                self.raw[index] = Some(vec![value]);
            }
            Kind::One => match attached.or_else(|| self.next_value(specs)) {
                Some(value) => self.raw[index] = Some(vec![value]),
                None => missing(self),
            },
            Kind::Many => {
                let Some(first) = attached.or_else(|| self.next_value(specs)) else {
                    return missing(self);
                };
                let mut values = split_list(&first);
                // A comma-separated list is complete. Otherwise values run on
                // until the next flag.
                if !first.contains(',') {
                    while let Some(value) = self.next_value(specs) {
                        values.push(value);
                    }
                }
                self.raw[index].get_or_insert_default().extend(values);
            }
        }
    }

    fn next_value(&mut self, specs: &[&Spec]) -> Option<String> {
        self.tokens.pop_front_if(|t| !is_flag(t, specs))
    }

    /// Drops the values after something unknown, so one mistake is reported
    /// once.
    fn skip_values(&mut self, specs: &[&Spec]) {
        while self.next_value(specs).is_some() {}
    }

    fn unknown(&mut self, typed: &str, group: Option<&str>, specs: &[&Spec]) {
        let names = specs
            .iter()
            .filter(|s| !s.hidden)
            .flat_map(|s| std::iter::once(&s.name).chain(&s.aliases))
            .map(String::as_str);
        // Any single letter is one edit from any other, so only long names help.
        let name = group.unwrap_or(typed).trim_start_matches('-');
        let suggestion = closest(name, names.filter(|n| n.chars().count() > 1)).map(flag);
        self.errors.push(UsageError::UnknownOption {
            flag: typed.to_owned(),
            group: group.map(str::to_owned),
            suggestion,
        });
    }
}

/// Whether a token is a flag. `-` alone and negative numbers are values, unless
/// an option claims the digit as a short flag.
fn is_flag(token: &str, specs: &[&Spec]) -> bool {
    let Some(rest) = token.strip_prefix('-') else {
        return false;
    };
    let Some(first) = rest.chars().next() else {
        return false;
    };
    let numeric = (first.is_ascii_digit() || first == '.') && rest.parse::<f64>().is_ok();
    !numeric || specs.iter().any(|s| s.answers_to(&first.to_string()))
}

/// Splits on the first `=`, so `--name=a=b` has the value `a=b`.
fn split_value(token: &str) -> (&str, Option<String>) {
    match token.split_once('=') {
        Some((name, value)) => (name, Some(value.to_owned())),
        None => (token, None),
    }
}

/// Splits a comma-separated list. Quotes protect commas inside an item.
pub(crate) fn split_list(text: &str) -> Vec<String> {
    if !text.contains(',') {
        return vec![text.to_owned()];
    }
    let mut items = vec![String::new()];
    let mut quote = None;
    for c in text.chars() {
        match quote {
            Some(open) if c == open => quote = None,
            None if matches!(c, '"' | '\'' | '`') => quote = Some(c),
            None if c == ',' => items.push(String::new()),
            _ => items.last_mut().expect("starts with one item").push(c),
        }
    }
    items
}
