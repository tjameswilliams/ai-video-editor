//! Passes tools on like the app does when an agent starts it. For tests.

fn main() {
    let value = |name: &str| std::env::var(name).unwrap_or_default();
    eprintln!("Connecting to {}", value("AVE_ADDRESS"));
    if let Err(e) = ave_connect::bridge(&value("AVE_ADDRESS"), &value("AVE_TOKEN")) {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
