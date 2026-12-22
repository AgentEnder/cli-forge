use cli_forge::{arg, cli};

fn main() {
    let _ = cli("app").option(arg!(port: u16)).handler(|args| {
        let port: String = args.port;
        println!("{port}");
    });
}
