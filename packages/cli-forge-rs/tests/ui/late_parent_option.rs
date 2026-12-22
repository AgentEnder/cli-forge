use cli_forge::{arg, cli};

fn main() {
    let _ = cli("app")
        .command("serve", |c| c.handler(|args| println!("{}", args.verbose)))
        .option(arg!(verbose: bool));
}
