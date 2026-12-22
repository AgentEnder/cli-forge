# cli-forge-rs

A Rust version of [CLI Forge](../cli-forge). You define a CLI by chaining methods, and handlers read each argument as a typed field.

```rust,no_run
use std::process::ExitCode;

use cli_forge::{arg, choices, cli};

choices! {
    #[derive(Debug, Clone, Copy)]
    enum Target { Dev => "dev", Prod => "prod" }
}

fn main() -> ExitCode {
    cli("my-app")
        .version(env!("CARGO_PKG_VERSION"))
        .option(arg!(verbose: bool).alias("v").describe("Print more"))
        .command("deploy", |c| {
            c.describe("Deploy the app")
                .positional(arg!(dir: std::path::PathBuf))
                .option(arg!(target: Target).default(Target::Dev))
                .option(arg!(replicas: Option<u8>).env("REPLICAS"))
                .handler(|args| {
                    println!("{} to {}", args.dir.display(), args.target);
                    if args.verbose {
                        println!("replicas: {:?}", args.replicas);
                    }
                })
        })
        .forge()
}
```

The crate has no runtime dependencies and uses no procedural macros. It is experimental and is not published.

## How the types work

`arg!(port: u16)` defines a small struct with one field, `port`, that dereferences to the arguments declared before it. Each `.option()` call wraps the previous type, so `args.port` is normal field access. Misspelled names and wrong types fail to compile, and editors complete the fields.

The type you declare is the type you read:

| Declaration       | When absent               |
| ----------------- | ------------------------- |
| `port: u16`       | an error, or `.default()` |
| `host: Option<T>` | `None`                    |
| `verbose: bool`   | `false`                   |
| `files: Vec<T>`   | an empty `Vec`            |

`T` is any type that implements `FromStr`.

## Differences from the TypeScript package

- A subcommand inherits the options its parent declared before `.command()`. This replaces `inherits` and `excludes`.
- Unknown options and arguments are always errors.
- Everything after `--` is a positional value.
- A negative number such as `-5` is always a value, unless an option uses the digit as a short flag.
- Boolean environment variables accept `true`, `false`, `1` and `0`. Other values are errors.
- Values are never written back to the environment.

Config files, middleware, prompts, shell completion, docs generation, `conflicts` and `implies` are not implemented.

## Known limits

- The type of `args` has no name you can write. A function can return `Cli<impl Args>`, but its caller cannot read the fields the function added.
- A command with more than about 120 options, counting inherited ones, needs `#![recursion_limit = "256"]` in your crate.
- A list option reads values until the next flag, so `--files a serve` takes `serve` as a file. Put the subcommand first or use `--files=a,b`.
- A list value that contains a comma is split, and quotes in it (including an apostrophe) group text and are removed. This also applies to positional lists, so put `--` before file names that may contain commas.
- Arguments must be valid UTF-8, including paths.

## Development

```sh
nx test cli-forge-rs
nx lint cli-forge-rs
```

The tests in `tests/ui` check compiler errors. After an intended change, update them with `TRYBUILD=overwrite cargo test --test ui`.
