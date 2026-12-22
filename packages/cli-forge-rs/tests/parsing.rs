//! Parsing rules. Most mirror the specs in `packages/parser`.

use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;

use cli_forge::{Args, Cli, Error, Outcome, UsageError, arg, choices, cli};

choices! {
    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Target { Dev => "dev", Prod => "prod" }
}

/// Runs a definition and returns what its handler saw as text.
macro_rules! run {
    ($cli:expr, $argv:expr, |$args:ident| $seen:expr) => {
        run!($cli, $argv, |_key| None, |$args| $seen)
    };
    ($cli:expr, $argv:expr, $env:expr, |$args:ident| $seen:expr) => {{
        let seen = Rc::new(RefCell::new(String::new()));
        let sink = Rc::clone(&seen);
        let argv: &[&str] = &$argv;
        $cli.handler(move |$args| *sink.borrow_mut() = format!("{:?}", $seen))
            .forge_with(argv.iter().copied(), $env)
            .map(|_| seen.take())
            .map_err(|e| e.to_string())
    }};
}

fn ok(text: &str) -> Result<String, String> {
    Ok(text.to_owned())
}

fn err(text: &str) -> Result<String, String> {
    Err(text.to_owned())
}

#[test]
fn declared_types_decide_what_absence_means() {
    let build = || {
        cli("app")
            .option(arg!(port: u16).default(3000))
            .option(arg!(host: Option<String>))
            .option(arg!(verbose: bool))
            .option(arg!(files: Vec<PathBuf>))
    };
    assert_eq!(
        run!(build(), [], |a| (a.port, &a.host, a.verbose, &a.files)),
        ok("(3000, None, false, [])")
    );
    assert_eq!(
        run!(
            build(),
            ["--port=80", "--host", "x", "--verbose", "--files", "a", "b"],
            |a| (a.port, &a.host, a.verbose, &a.files)
        ),
        ok(r#"(80, Some("x"), true, ["a", "b"])"#)
    );
    assert_eq!(
        run!(cli("app").option(arg!(port: u16)), [], |a| a.port),
        err("Missing required argument: --port")
    );
}

#[test]
fn names_accept_dashes_underscores_and_raw_identifiers() {
    let build = || {
        cli("app")
            .option(arg!(log_level: Option<String>))
            .option(arg!(r#type: Option<String>))
    };
    for argv in [["--log-level=x", "--type=y"], ["--log_level=x", "--type=y"]] {
        assert_eq!(
            run!(build(), argv, |a| (&a.log_level, &a.r#type)),
            ok(r#"(Some("x"), Some("y"))"#)
        );
    }
}

#[test]
fn leading_underscores_are_not_part_of_the_name() {
    let app = cli("app").option(arg!(_port: Option<u16>));
    assert_eq!(run!(app, ["--port=80"], |a| a._port), ok("Some(80)"));
}

#[test]
fn long_aliases_accept_dashes_and_underscores() {
    for alias in ["log_level", "log-level"] {
        for flag in ["--log_level=x", "--log-level=x", "--level=x"] {
            let app = cli("app").option(arg!(level: Option<String>).alias(alias));
            assert_eq!(
                run!(app, [flag], |a| &a.level),
                ok(r#"Some("x")"#),
                "{alias} {flag}"
            );
        }
    }
    let app = cli("app").option(arg!(blank: bool).alias("_"));
    assert_eq!(run!(app, ["-_"], |a| a.blank), ok("true"));
}

#[test]
#[should_panic(expected = "alias `-p` must be a name without leading dashes")]
fn aliases_written_with_dashes_are_rejected() {
    let _ = cli("app").option(arg!(port: u16).alias("-p"));
}

#[test]
#[should_panic(expected = "`log-level` is already declared")]
fn aliases_that_differ_only_in_spelling_collide() {
    let _ = cli("app")
        .option(arg!(log_level: Option<String>))
        .option(arg!(level: Option<String>).alias("log_level"));
}

#[test]
fn short_flag_groups() {
    let build = || {
        cli("app")
            .option(arg!(foo: bool).alias("f"))
            .option(arg!(bar: bool).alias("b"))
            .option(arg!(name: Option<String>).alias("n"))
            .option(arg!(list: Vec<String>).alias("l"))
            .positional(arg!(pos: Option<String>))
    };
    let cases: &[(&[&str], &str)] = &[
        (
            &["-fb", "hello"],
            r#"(true, true, None, [], Some("hello"))"#,
        ),
        (
            &["-fn", "value"],
            r#"(true, false, Some("value"), [], None)"#,
        ),
        (&["-fn=value"], r#"(true, false, Some("value"), [], None)"#),
        (&["-fnvalue"], r#"(true, false, Some("value"), [], None)"#),
        (&["-fna=b"], r#"(true, false, Some("a=b"), [], None)"#),
        (&["-nf", "x"], r#"(false, false, Some("f"), [], Some("x"))"#),
        (
            &["-lf", "a", "b"],
            r#"(false, false, None, ["f", "a", "b"], None)"#,
        ),
        (&["-fb=false"], "(true, false, None, [], None)"),
        (&["-n=", "x"], r#"(false, false, Some(""), [], Some("x"))"#),
    ];
    for (argv, expected) in cases {
        let seen = run!(build(), *argv, |a| (a.foo, a.bar, &a.name, &a.list, &a.pos));
        assert_eq!(seen, ok(expected), "{argv:?}");
    }
    assert_eq!(
        run!(build(), ["-fx"], |a| a.foo),
        err("Unknown option: -x (in -fx)")
    );
    assert_eq!(
        run!(build(), ["-xz", "v"], |a| a.foo),
        err("Unknown option: -xz")
    );
}

#[test]
fn values_that_start_with_a_dash() {
    let build = || {
        cli("app")
            .option(arg!(grep: Option<String>).alias("g"))
            .option(arg!(offset: Option<i32>).alias("o"))
            .option(arg!(nums: Vec<i32>))
    };
    let cases: &[(&[&str], &str)] = &[
        (&["--offset=-5"], "(None, Some(-5), [])"),
        (&["--offset", "-5"], "(None, Some(-5), [])"),
        (&["-o-5"], "(None, Some(-5), [])"),
        (&["--grep=--foo"], r#"(Some("--foo"), None, [])"#),
        (&["-g-foo"], r#"(Some("-foo"), None, [])"#),
        (&["--grep", "-"], r#"(Some("-"), None, [])"#),
        (&["--nums=-1", "2"], "(None, None, [-1, 2])"),
        (&["--nums", "-1", "-2"], "(None, None, [-1, -2])"),
    ];
    for (argv, expected) in cases {
        let seen = run!(build(), *argv, |a| (&a.grep, a.offset, &a.nums));
        assert_eq!(seen, ok(expected), "{argv:?}");
    }
    assert_eq!(
        run!(build(), ["--grep", "-o", "5"], |a| a.offset),
        err("Expected a value for --grep")
    );
}

#[test]
fn a_required_option_without_a_value_is_reported_once() {
    assert_eq!(
        run!(cli("app").option(arg!(port: u16)), ["--port"], |a| a.port),
        err("Expected a value for --port")
    );
}

#[test]
fn booleans_can_be_negated() {
    let build = || cli("app").option(arg!(color: bool).alias("c").default(true));
    for (argv, expected) in [
        ("--no-color", "false"),
        ("--no-c", "false"),
        ("--no-color=false", "true"),
        ("--color=false", "false"),
        ("--color=", "true"),
    ] {
        assert_eq!(run!(build(), [argv], |a| a.color), ok(expected), "{argv}");
    }
    assert_eq!(
        run!(build(), ["--color", "false"], |a| a.color),
        ok("false")
    );
    assert!(run!(build(), ["--color=maybe"], |a| a.color).is_err());
}

#[test]
fn lists() {
    let build = || cli("app").option(arg!(tag: Vec<String>));
    for argv in [
        &["--tag", "a", "b"][..],
        &["--tag", "a,b"],
        &["--tag=a", "--tag=b"],
    ] {
        assert_eq!(
            run!(build(), argv, |a| &a.tag),
            ok(r#"["a", "b"]"#),
            "{argv:?}"
        );
    }
    assert_eq!(
        run!(build(), [r#"--tag="a,b",c"#], |a| &a.tag),
        ok(r#"["a,b", "c"]"#)
    );
    assert_eq!(
        run!(
            cli("app").option(arg!(tag: Vec<String>).required()),
            [],
            |a| &a.tag
        ),
        err("Missing required argument: --tag")
    );
}

#[test]
fn positionals() {
    let build = || {
        cli("app")
            .positional(arg!(from: String))
            .positional(arg!(rest: Vec<String>))
            .option(arg!(dry: bool))
    };
    assert_eq!(
        run!(build(), ["a", "b", "--dry", "c"], |a| (
            &a.from, &a.rest, a.dry
        )),
        ok(r#"("a", ["b", "c"], true)"#)
    );
    assert_eq!(
        run!(build(), ["--from=x", "y"], |a| (&a.from, &a.rest)),
        ok(r#"("x", ["y"])"#)
    );
    assert_eq!(
        run!(build(), ["a", "--", "--dry", "b,c"], |a| (&a.rest, a.dry)),
        ok(r#"(["--dry", "b,c"], false)"#)
    );
    assert_eq!(
        run!(build(), [], |a| &a.from),
        err("Missing required argument: <from>")
    );
    assert_eq!(run!(cli("app"), ["x"], |_a| ()), err("Unknown argument: x"));
}

#[test]
fn choices_and_validation() {
    let build = || {
        cli("app")
            .option(arg!(target: Target).default(Target::Dev))
            .option(arg!(port: u16).default(3000).validate(|p| match p {
                1024.. => Ok(()),
                _ => Err("must be 1024 or higher"),
            }))
    };
    assert_eq!(
        run!(build(), ["--target", "prod"], |a| a.target),
        ok("Prod")
    );
    assert_eq!(
        run!(build(), ["--target", "x", "--port", "80"], |a| a.port),
        err(
            "--target: invalid value \"x\": expected one of dev, prod\n--port: must be 1024 or higher"
        )
    );
}

#[test]
fn environment() {
    let env = |key: &str| match key {
        "APP_LOG_LEVEL" => Some("debug".to_owned()),
        "APP_COLOR" => Some("0".to_owned()),
        "APP_TAGS" => Some("a,b".to_owned()),
        "APP_PORT" => Some("nope".to_owned()),
        "TOKEN" => Some("secret".to_owned()),
        "APP_EMPTY" => Some(String::new()),
        _ => None,
    };
    let build = || {
        cli("app")
            .env("APP_")
            .option(arg!(log_level: Option<String>))
            .option(arg!(color: bool).default(true))
            .option(arg!(tags: Vec<String>))
            .option(arg!(empty: Option<String>))
    };
    assert_eq!(
        run!(build(), [], env, |a| (
            &a.log_level,
            a.color,
            &a.tags,
            &a.empty
        )),
        ok(r#"(Some("debug"), false, ["a", "b"], None)"#)
    );
    assert_eq!(
        run!(build(), ["--log-level", "info"], env, |a| &a.log_level),
        ok(r#"Some("info")"#)
    );
    assert_eq!(
        run!(build().option(arg!(port: u16)), [], env, |a| a.port),
        err("APP_PORT: invalid value \"nope\": invalid digit found in string")
    );
    assert_eq!(
        run!(
            build().option(arg!(port: Option<u16>).no_env()),
            [],
            env,
            |a| a.port
        ),
        ok("None")
    );
    assert_eq!(
        run!(
            cli("app").option(arg!(token: String).env("TOKEN")),
            [],
            env,
            |a| &a.token
        ),
        ok(r#""secret""#)
    );
}

fn nested(seen: Rc<RefCell<String>>) -> Cli<impl Args> {
    cli("app")
        .version("1.2.3")
        .option(arg!(verbose: bool).alias("v").describe("Print more"))
        .command("serve", move |c| {
            c.describe("Start the server")
                .option(
                    arg!(port: u16)
                        .alias("p")
                        .default(3000)
                        .describe("Port to use"),
                )
                .option(arg!(target: Option<Target>))
                .positional(arg!(dir: String))
                .handler(move |a| {
                    *seen.borrow_mut() = format!("{} {} {}", a.verbose, a.port, a.dir);
                })
        })
        .command("db", |c| {
            c.command("migrate", |c| c.handler(|a| assert!(a.verbose)))
                .command("fail", |c| c.handler(|_| Err::<(), _>("no database")))
        })
        .option(arg!(root_only: bool))
        .handler(|a| assert!(a.root_only))
}

fn forge(argv: &[&str]) -> (Result<Outcome, Error>, String) {
    let seen = Rc::new(RefCell::new(String::new()));
    let result = nested(Rc::clone(&seen)).forge_with(argv.iter().copied(), |_| None);
    (result, seen.take())
}

#[test]
fn subcommands_inherit_the_options_declared_before_them() {
    for argv in [
        &["-v", "serve", "x", "-p", "80"][..],
        &["serve", "-vp80", "x"],
        &["serve", "--", "x"],
    ] {
        let (result, seen) = forge(argv);
        result.unwrap();
        let expected = if argv.len() == 3 && argv[1] == "--" {
            "false 3000 x"
        } else {
            "true 80 x"
        };
        assert_eq!(seen, expected);
    }
    forge(&["db", "-v", "migrate"]).0.unwrap();
    forge(&["--root-only"]).0.unwrap();
}

#[test]
fn options_declared_after_a_subcommand_are_not_inherited() {
    let error = forge(&["--root-only", "db", "migrate"]).0.unwrap_err();
    assert_eq!(
        error.to_string(),
        "--root-only cannot be used with the db command"
    );
    let error = forge(&["db", "migrate", "--root-only"]).0.unwrap_err();
    assert_eq!(error.to_string(), "Unknown option: --root-only");
}

#[test]
fn errors_are_collected_and_suggest_fixes() {
    let Error::Usage(errors) = forge(&["serve", "--prot", "80", "--target", "x"])
        .0
        .unwrap_err()
    else {
        panic!("expected a usage error");
    };
    assert_eq!(errors.len(), 3);
    assert_eq!(
        errors[0].to_string(),
        "Unknown option: --prot. Did you mean --port?"
    );
    assert_eq!(errors[2], UsageError::MissingRequired("<dir>".into()));

    let error = forge(&["srve", "x", "--root-only"]).0.unwrap_err();
    assert_eq!(
        error.to_string(),
        "Unknown command: srve. Did you mean serve?"
    );
    assert_eq!(
        forge(&["db"]).0.unwrap_err().to_string(),
        "A command is required"
    );
    assert!(
        matches!(forge(&["db", "fail"]).0, Err(Error::Handler(e)) if e.to_string() == "no database")
    );
}

#[test]
fn help_and_version() {
    let help = |argv: &[&str]| match forge(argv).0 {
        Ok(Outcome::Help(text)) => text,
        other => panic!("expected help, got {other:?}"),
    };
    assert_eq!(
        help(&["--help"]),
        "\
Usage: app [command] [options]

Commands:
  serve  Start the server
  db

Options:
  --verbose, -v  Print more
  --root-only
  --help, -h     Show help
  --version      Show the version

Run `app [command] --help` for more on a command"
    );
    let serve = "\
Usage: app serve [options] <dir>
Start the server

Arguments:
  dir  [required]

Options:
  --verbose, -v  Print more
  --port, -p     Port to use [default: 3000]
  --target       (dev, prod)
  --help, -h     Show help
  --version      Show the version";
    assert_eq!(help(&["serve", "--help"]), serve);
    assert_eq!(help(&["-h", "serve", "--bogus"]), serve);
    assert_eq!(
        forge(&["--version"]).0.unwrap(),
        Outcome::Version("1.2.3".into())
    );
}

#[test]
fn builders_run_only_when_used() {
    let app = cli("app")
        .command("a", |c| c.handler(|_| ()))
        .command("b", |_| -> Cli<()> { panic!("built b") });
    app.forge_from(["a"]).unwrap();
}

#[test]
fn verify_accepts_a_sound_definition() {
    nested(Rc::default()).verify();
}

#[test]
#[should_panic(expected = "`verbose` is already declared on `app sub`")]
fn verify_finds_duplicates_in_subcommands() {
    cli("app")
        .option(arg!(verbose: bool))
        .command("sub", |c| c.option(arg!(verbose: bool)))
        .verify();
}
