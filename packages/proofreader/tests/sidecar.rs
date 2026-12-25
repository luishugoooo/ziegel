use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

#[test]
fn sidecar_handles_ping_check_style_default_off_multilang_and_close() {
    let bin = env!("CARGO_BIN_EXE_ziegel-proofreader");
    let data_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("data");
    let mut child = Command::new(bin)
        .arg("--data-dir")
        .arg(&data_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ziegel-proofreader");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    let mut call = |req: Value| -> Value {
        writeln!(stdin, "{req}").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str(&line).expect("valid json response")
    };

    let ping = call(json!({"id": 1, "op": "ping"}));
    assert_eq!(ping["ok"], true);
    assert_eq!(
        ping["languages"],
        json!(["de-DE", "en-GB", "en-US", "fr-FR"])
    );

    // Style is off by default; grammar and spelling still run with exact UTF-16 ranges.
    let check = call(json!({
        "id": 2,
        "op": "check",
        "docId": "note:1",
        "language": "en-US",
        "text": "🧱 She go to school. In order to test writting.",
        "spans": [[3, 47]]
    }));
    assert_eq!(check["ok"], true);
    assert_eq!(check["language"], "en-US");
    let diags = check["diagnostics"].as_array().unwrap();
    assert!(diags.iter().any(|d| d["word"] == "go" && d["from"] == 7));
    assert!(diags.iter().any(|d| d["word"] == "writting"));
    assert!(diags.iter().all(|d| d["kind"] != "style"));

    // Enabling style explicitly surfaces stylistic advice.
    let with_style = call(json!({
        "id": 3,
        "op": "check",
        "docId": "note:1",
        "language": "en-US",
        "text": "In order to verify this.",
        "style": true
    }));
    assert_eq!(with_style["ok"], true);
    assert!(
        with_style["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["kind"] == "style")
    );

    // Multi-language configured list automatically selects German for German prose.
    let german = call(json!({
        "id": 4,
        "op": "check",
        "docId": "note:2",
        "languages": ["en-US", "de-DE"],
        "text": "Die Ergebnisse sind nicht eindeutig und ich ist hier."
    }));
    assert_eq!(german["ok"], true);
    assert_eq!(german["language"], "de-DE");
    assert!(
        german["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["kind"] == "grammar")
    );

    // Vocabulary suppresses custom terms.
    let vocab = call(json!({
        "id": 5,
        "op": "check",
        "docId": "note:1",
        "language": "en-US",
        "text": "Ziegelwork is ready.",
        "vocabulary": ["Ziegelwork"]
    }));
    assert_eq!(vocab["ok"], true);
    assert!(vocab["diagnostics"].as_array().unwrap().is_empty());

    // Malformed request with an id returns an immediate error bound to that id.
    let bad = call(json!({"id": 99, "op": "unknownOp"}));
    assert_eq!(bad["id"], 99);
    assert_eq!(bad["ok"], false);

    // Close session and cleanly exit on stdin EOF.
    let close = call(json!({"id": 6, "op": "close", "docId": "note:1"}));
    assert_eq!(close["ok"], true);

    drop(stdin);
    let status = child.wait().unwrap();
    assert!(status.success());
}
