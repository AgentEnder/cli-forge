use crate::cli::Core;
use crate::engine::{Spec, flag};

pub(crate) fn render(mut core: Core) -> String {
    let path = core.path.join(" ");
    let children = core.take_children();
    let specs: Vec<&Spec> = core
        .slots
        .iter()
        .map(|s| &s.spec)
        .filter(|s| !s.hidden)
        .collect();
    let (positionals, options): (Vec<&Spec>, Vec<&Spec>) =
        specs.into_iter().partition(|s| s.positional);

    let mut usage = format!("Usage: {path}");
    if !children.is_empty() {
        usage.push_str(" [command]");
    }
    usage.push_str(" [options]");
    for spec in &positionals {
        let name = &spec.name;
        usage.push_str(&if spec.required {
            format!(" <{name}>")
        } else {
            format!(" [{name}]")
        });
    }

    let mut out = vec![usage];
    out.extend(core.description.clone());
    let commands = children.iter().map(|child| {
        let name = child.path.last().cloned().unwrap_or_default();
        (name, child.description.clone().unwrap_or_default())
    });
    section(&mut out, "Commands", commands.collect());
    let positionals = positionals.iter().map(|s| (s.name.clone(), details(s)));
    section(&mut out, "Arguments", positionals.collect());

    let mut rows: Vec<_> = options.iter().map(|s| (flags(s), details(s))).collect();
    let free = |name: &str| !core.slots.iter().any(|s| s.spec.answers_to(name));
    if free("help") {
        let names = if free("h") { "--help, -h" } else { "--help" };
        rows.push((names.to_owned(), "Show help".to_owned()));
    }
    if core.version.is_some() && free("version") {
        rows.push(("--version".to_owned(), "Show the version".to_owned()));
    }
    section(&mut out, "Options", rows);

    if !children.is_empty() {
        out.push(String::new());
        out.push(format!(
            "Run `{path} [command] --help` for more on a command"
        ));
    }
    out.join("\n")
}

fn section(out: &mut Vec<String>, title: &str, rows: Vec<(String, String)>) {
    if rows.is_empty() {
        return;
    }
    let width = rows
        .iter()
        .map(|(name, _)| name.chars().count())
        .max()
        .unwrap_or(0);
    out.push(String::new());
    out.push(format!("{title}:"));
    for (name, details) in rows {
        let line = format!("  {name:width$}  {details}");
        out.push(line.trim_end().to_owned());
    }
}

fn flags(spec: &Spec) -> String {
    let names = std::iter::once(&spec.name).chain(&spec.aliases);
    names.map(|n| flag(n)).collect::<Vec<_>>().join(", ")
}

fn details(spec: &Spec) -> String {
    let mut parts: Vec<String> = spec.description.iter().cloned().collect();
    if let Some(choices) = spec.choices {
        parts.push(format!("({})", choices.join(", ")));
    }
    if let Some(default) = &spec.default_text {
        parts.push(format!("[default: {default}]"));
    } else if spec.required {
        parts.push("[required]".to_owned());
    }
    parts.join(" ")
}
