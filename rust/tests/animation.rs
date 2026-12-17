use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

#[test]
fn instant_and_live_karaoke_emit_one_complete_frame_per_update() {
    let mut engine = Command::new(env!("CARGO_BIN_EXE_typesub-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = engine.stdin.take().unwrap();
    let mut frames = BufReader::new(engine.stdout.take().unwrap()).lines();
    assert!(frames.next().unwrap().unwrap().contains("ready"));
    for (command, expected) in [
        ("settings\tanimation=instant", ""),
        ("start\t银行", "银行"),
        ("partial\t银行行长", "银行行长"),
        ("settings\tanimation=karaoke", "银行行长"),
        ("start-live\thello", "hello"),
        ("partial-live\thello world", "hello world"),
        ("clear", ""),
    ] {
        writeln!(input, "{command}").unwrap();
        let frame = frames.next().unwrap().unwrap();
        assert!(frame.contains(&format!("\"typed\":\"{expected}\"")), "{frame}");
        assert!(frame.contains("\"cursor\":false"));
        if expected == "银行" {
            assert!(frame.contains("[\"yín\",\"háng\"]"));
        }
    }
    writeln!(input, "start\t你好").unwrap();
    let first = frames.next().unwrap().unwrap();
    assert!(first.contains("\"karaokeText\":\"你好\""));
    assert!(first.contains("\"typed\":\"\""));
    writeln!(input, "shutdown").unwrap();
    assert!(engine.wait().unwrap().success());
}
