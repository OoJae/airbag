//! Writes the measured transactions to `tests/litesvm/results/<suite>.json`
//! (input to docs/CU_TABLE.md) and prints a compact table.

use std::path::Path;

use crate::env::{program_label, Env, TxReport};

#[derive(serde::Serialize)]
struct Row<'a> {
    label: &'a str,
    ok: bool,
    custom_code: Option<u32>,
    tx_cu: u64,
    size: usize,
    version: &'a str,
    static_keys: usize,
    alt_keys: usize,
    total_keys: usize,
    signatures: usize,
    frames: Vec<FrameRow>,
}

#[derive(serde::Serialize)]
struct FrameRow {
    depth: usize,
    program: String,
    ix: String,
    cu: u64,
    self_cu: u64,
}

pub fn write(env: &Env, suite: &str) {
    write_reports(&env.reports, suite)
}

pub fn write_reports(reports: &[TxReport], suite: &str) {
    let rows: Vec<Row> = reports
        .iter()
        .map(|r| Row {
            label: &r.label,
            ok: r.ok,
            custom_code: r.custom_code,
            tx_cu: r.tx_cu,
            size: r.size,
            version: r.version,
            static_keys: r.static_keys,
            alt_keys: r.alt_keys,
            total_keys: r.total_keys(),
            signatures: r.signatures,
            frames: r
                .frames
                .iter()
                .map(|f| FrameRow { depth: f.depth, program: program_label(&f.program), ix: f.ix.clone(), cu: f.cu, self_cu: f.self_cu })
                .collect(),
        })
        .collect();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("results");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{suite}.json"));
    std::fs::write(&path, serde_json::to_string_pretty(&rows).unwrap()).unwrap();
    println!("\n=== {suite}: {} transactions -> {}", rows.len(), path.display());
    for r in reports {
        r.print();
    }
}
