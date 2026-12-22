//! Runs the examples with the assertions their TypeScript versions declare.

use std::process::{Command, Output};

fn basic_cli(args: &[&str]) -> Output {
    Command::new(env!("CARGO"))
        .args(["run", "--quiet", "--locked", "--example", "basic-cli", "--"])
        .args(args)
        .output()
        .expect("cargo runs")
}

#[test]
fn basic_cli_example() {
    for (args, expected) in [
        (&["hello"][..], "Hello, World!"),
        (&["hello", "--name", "Alice"], "Hello, Alice!"),
        (&["goodbye", "--name", "Alice"], "Goodbye, Alice."),
        (
            &["goodbye", "--name", "Alice", "--excited"],
            "Goodbye, Alice!",
        ),
    ] {
        let output = basic_cli(args);
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), expected);
    }
    let failed = basic_cli(&["helo"]);
    assert_eq!(failed.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&failed.stderr);
    assert!(stderr.contains("Did you mean hello?"), "{stderr}");
}
