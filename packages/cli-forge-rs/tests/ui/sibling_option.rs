use cli_forge::{arg, cli};

fn main() {
    let _ = cli("app")
        .command("serve", |c| c.option(arg!(port: u16)).handler(|_| ()))
        .command("build", |c| c.handler(|args| println!("{}", args.port)));
}
