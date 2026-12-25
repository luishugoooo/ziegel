//! Check standard input and print diagnostics as JSON.
use std::io::{self, Read};
use ziegel_proofreader::{Options, Proofreader};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let lang = args
        .next()
        .ok_or("expected language tag (en, en-GB, de or fr)")?;
    let data = args.next().unwrap_or_else(|| "data".to_owned());
    let reader = Proofreader::load(data, lang.parse()?)?;
    let mut document = String::new();
    io::stdin().read_to_string(&mut document)?;
    let results = reader.check(&document, &Options::default());
    serde_json::to_writer_pretty(io::stdout().lock(), &results)?;
    println!();
    Ok(())
}
