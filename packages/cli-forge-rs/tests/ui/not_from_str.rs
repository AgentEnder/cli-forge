use cli_forge::{arg, cli};

struct Custom;

fn main() {
    let _ = cli("app").option(arg!(custom: Custom));
}
