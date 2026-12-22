//! The Rust version of `examples/basic-cli.ts`.

use std::process::ExitCode;

use cli_forge::{arg, cli};

fn main() -> ExitCode {
    cli("basic-cli")
        .command("hello", |c| {
            c.describe("Say hello")
                .option(
                    arg!(name: String)
                        .default("World")
                        .describe("The name to say hello to"),
                )
                .handler(|args| println!("Hello, {}!", args.name))
        })
        .command("goodbye", |c| {
            c.describe("Say goodbye")
                .option(
                    arg!(name: String)
                        .default("World")
                        .describe("The name to say goodbye to"),
                )
                .option(arg!(excited: bool).describe("Whether to say goodbye excitedly"))
                .handler(|args| {
                    let end = if args.excited { '!' } else { '.' };
                    println!("Goodbye, {}{end}", args.name);
                })
        })
        .forge()
}
