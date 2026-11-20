//! "No floating point outside tests": the library sources must not mention `f32`/`f64`
//! types or float literals outside comments. (`src/sf64.rs` implements binary64 on `u64`
//! bit patterns and never uses a float type.)

use std::path::Path;

fn rs_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    for e in std::fs::read_dir(dir).unwrap() {
        let p = e.unwrap().path();
        if p.is_dir() {
            rs_files(&p, out);
        } else if p.extension().map(|x| x == "rs").unwrap_or(false) {
            out.push(p);
        }
    }
}

/// Strip `//` comments (doc comments included) and string literals from a line.
fn code_part(line: &str) -> String {
    let mut out = String::new();
    let mut in_str = false;
    let b: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if !in_str && c == '/' && i + 1 < b.len() && b[i + 1] == '/' {
            break;
        }
        if c == '"' && (i == 0 || b[i - 1] != '\\') {
            in_str = !in_str;
            i += 1;
            continue;
        }
        if !in_str {
            out.push(c);
        }
        i += 1;
    }
    out
}

fn is_float_literal(tok: &str) -> bool {
    // e.g. 1.0, 2.5e3, 1e-9 (but not ranges like 0..4 or tuple fields like x.0)
    let t = tok.trim_start_matches('-');
    let mut chars = t.chars().peekable();
    let mut digits_before = 0;
    while let Some(c) = chars.peek() {
        if c.is_ascii_digit() || *c == '_' {
            digits_before += 1;
            chars.next();
        } else {
            break;
        }
    }
    if digits_before == 0 {
        return false;
    }
    let rest: String = chars.collect();
    (rest.starts_with('.') && rest.len() > 1 && rest[1..].chars().next().unwrap().is_ascii_digit())
        || (rest.starts_with('e') && rest[1..].chars().next().map(|c| c.is_ascii_digit() || c == '-').unwrap_or(false))
        || rest.starts_with("f32")
        || rest.starts_with("f64")
}

#[test]
fn library_sources_have_no_floating_point() {
    let mut files = Vec::new();
    rs_files(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut files);
    assert!(files.len() >= 15);
    let mut hits = Vec::new();
    for f in &files {
        let text = std::fs::read_to_string(f).unwrap();
        for (n, line) in text.lines().enumerate() {
            let code = code_part(line);
            for tok in code.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')) {
                let bare = tok.trim_matches('.');
                if bare.split('.').any(|w| w == "f32" || w == "f64") || is_float_literal(bare) {
                    hits.push(format!("{}:{}: {}", f.display(), n + 1, line.trim()));
                }
            }
        }
    }
    assert!(hits.is_empty(), "floating point in library code:\n{}", hits.join("\n"));
}

#[test]
fn the_scanner_catches_floats() {
    for s in ["let x: f64 = 1.0;", "x as f32", "let y = 2.5e3;", "let z = 1e-9;", "a.to_num::<f64>()"] {
        let code = code_part(s);
        let found = code
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-'))
            .any(|t| {
                let bare = t.trim_matches('.');
                bare.split('.').any(|w| w == "f32" || w == "f64") || is_float_literal(bare)
            });
        assert!(found, "{s}");
    }
    for s in ["for i in 0..4 {", "let a = x.0 + 1;", "// 1.0 in a comment", "Fx96::lit(\"0.5\")", "1i128 << 48"] {
        let code = code_part(s);
        let found = code
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-'))
            .any(|t| {
                let bare = t.trim_matches('.');
                bare.split('.').any(|w| w == "f32" || w == "f64") || is_float_literal(bare)
            });
        assert!(!found, "{s}");
    }
}
