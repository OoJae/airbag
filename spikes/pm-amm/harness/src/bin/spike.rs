//! Runs the full spike and writes:
//!   ../golden.json           exact on-chain vectors (+ host-math bit-exact flags)
//!   ../harness_results.json  CU table, fees, reserves, edge errors, depth table, PDA simulation
use pm_amm_harness::{env::spike_dir, scenario};

fn main() {
    let out = scenario::run();
    let dir = spike_dir();
    std::fs::write(dir.join("golden.json"), serde_json::to_string_pretty(&out.golden).unwrap()).unwrap();
    std::fs::write(dir.join("harness_results.json"), serde_json::to_string_pretty(&out.report).unwrap()).unwrap();
    println!("wrote {} and {}", dir.join("golden.json").display(), dir.join("harness_results.json").display());
    println!("golden summary: {}", out.report["golden_summary"]);
    if !out.mismatches.is_empty() {
        eprintln!("HOST-MATH MISMATCHES ({}):", out.mismatches.len());
        for m in &out.mismatches {
            eprintln!("  {m}");
        }
        std::process::exit(2);
    }
}
