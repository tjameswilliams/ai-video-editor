//! Shows what can be found out about the look of a site:
//! `cargo run -p ave-connect --example brand -- example.com`

use ave_ai::Cancel;

fn main() {
    for address in std::env::args().skip(1) {
        let started = std::time::Instant::now();
        match ave_connect::read_brand(&address, &Cancel::default()) {
            Ok(brand) => {
                println!("{}", brand.in_words());
                for mark in &brand.marks {
                    println!(
                        "* {}: {}",
                        mark.what,
                        mark.address().unwrap_or("in the page")
                    );
                }
            }
            Err(problem) => println!("{address}: {problem}"),
        }
        println!("({:.1} s)\n", started.elapsed().as_secs_f64());
    }
}
