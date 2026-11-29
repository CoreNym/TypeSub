use std::io::{self, BufRead, Write};
use std::sync::OnceLock;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use pinyin_pro::{
    add_traditional_dict, get_pinyin, options::SurnameMode, pinyin_utils::strip_tone,
};

#[derive(Clone, Debug)]
struct Settings {
    interval_ms: u64,
    pinyin: bool,
    tone: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            interval_ms: 45,
            pinyin: true,
            tone: true,
        }
    }
}

enum Command {
    Start(String),
    Partial(String),
    Stop,
    Settings(Settings),
    Shutdown,
}

struct Timeline {
    chars: Vec<char>,
    syllables: Vec<String>,
    visible: usize,
    next: Instant,
    interval: Duration,
    completed: bool,
}

impl Timeline {
    fn new(text: String, now: Instant, settings: &Settings) -> Self {
        let chars: Vec<_> = text.chars().collect();
        Self {
            syllables: caption_syllables(&chars, settings),
            chars,
            visible: 0,
            next: now,
            interval: Duration::from_millis(settings.interval_ms.clamp(20, 200)),
            completed: false,
        }
    }

    fn partial(&mut self, text: String, now: Instant, settings: &Settings) {
        let next: Vec<char> = text.chars().collect();
        let stable = self
            .chars
            .iter()
            .zip(&next)
            .take_while(|(a, b)| a == b)
            .count();
        self.visible = self.visible.min(stable);
        self.chars = next;
        self.syllables = caption_syllables(&self.chars, settings);
        self.completed = false;
        self.next = now;
    }

    fn apply_settings(&mut self, previous: &Settings, next: &Settings) {
        self.interval = Duration::from_millis(next.interval_ms.clamp(20, 200));
        if previous.pinyin != next.pinyin || previous.tone != next.tone {
            self.syllables = caption_syllables(&self.chars, next);
        }
    }

    fn advance(&mut self, now: Instant) -> bool {
        let before = self.visible;
        let lag = now.saturating_duration_since(self.next);
        if lag > Duration::from_millis(1200) {
            self.visible = self.chars.len();
        } else {
            while self.visible < self.chars.len() && now >= self.next {
                self.visible += 1;
                let pause = if matches!(
                    self.chars[self.visible - 1],
                    '，' | '。' | '？' | '！' | ',' | '?' | '!'
                ) {
                    Duration::from_millis(180)
                } else {
                    Duration::ZERO
                };
                self.next += self.interval + pause;
            }
        }
        self.completed = self.visible == self.chars.len();
        before != self.visible
    }

    fn visible_text(&self) -> String {
        self.chars.iter().take(self.visible).collect()
    }

    fn visible_syllables(&self) -> &[String] {
        &self.syllables[..self.visible.min(self.syllables.len())]
    }

    fn timeout(&self) -> Duration {
        if self.completed {
            Duration::from_secs(3600)
        } else {
            self.next.saturating_duration_since(Instant::now())
        }
    }
}

fn escape_json(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '"' => result.push_str("\\\""),
            '\\' => result.push_str("\\\\"),
            '\n' => result.push_str("\\n"),
            '\r' => result.push_str("\\r"),
            '\t' => result.push_str("\\t"),
            control if control < ' ' => {
                use std::fmt::Write as _;
                let _ = write!(result, "\\u{:04x}", control as u32);
            }
            other => result.push(other),
        }
    }
    result
}

fn caption_syllables(chars: &[char], settings: &Settings) -> Vec<String> {
    if !settings.pinyin {
        return Vec::new();
    }
    static TRADITIONAL_DICTIONARY: OnceLock<()> = OnceLock::new();
    TRADITIONAL_DICTIONARY.get_or_init(|| {
        let entries: Vec<_> = include_str!("../data/traditional.tsv")
            .lines()
            .filter_map(|line| line.split_once('\t'))
            .map(|(from, to)| (from.to_owned(), to.to_owned()))
            .collect();
        add_traditional_dict(&entries);
    });
    // Resolve readings using the entire caption, preserving slots for non-Hanzi.
    let (readings, _) = get_pinyin(chars, SurnameMode::Off, true);
    readings
        .into_iter()
        .map(|reading| {
            if !reading.is_zh {
                String::new()
            } else if settings.tone {
                reading.result
            } else {
                strip_tone(&reading.result)
            }
        })
        .collect()
}

fn emit(timeline: Option<&Timeline>) {
    let text = timeline.map(Timeline::visible_text).unwrap_or_default();
    let syllables = timeline
        .map(Timeline::visible_syllables)
        .unwrap_or_default()
        .iter()
        .map(|s| format!("\"{}\"", escape_json(s)))
        .collect::<Vec<_>>()
        .join(",");
    println!(
        "{{\"event\":\"frame\",\"typed\":\"{}\",\"syllables\":[{}],\"cursor\":{}}}",
        escape_json(&text),
        syllables,
        timeline.is_some()
    );
    let _ = io::stdout().flush();
}

fn reader() -> Receiver<Command> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            let mut parts = line.splitn(2, '\t');
            let command = match parts.next().unwrap_or_default() {
                "start" => Command::Start(parts.next().unwrap_or_default().to_string()),
                "partial" => Command::Partial(parts.next().unwrap_or_default().to_string()),
                "stop" | "clear" => Command::Stop,
                "shutdown" => {
                    let _ = tx.send(Command::Shutdown);
                    break;
                }
                "settings" => {
                    let mut settings = Settings::default();
                    for pair in parts.next().unwrap_or_default().split(';') {
                        let mut kv = pair.splitn(2, '=');
                        match kv.next().unwrap_or_default() {
                            "minInterval" => {
                                settings.interval_ms =
                                    kv.next().unwrap_or("45").parse().unwrap_or(45)
                            }
                            "pinyin" => settings.pinyin = kv.next().unwrap_or("1") == "1",
                            "tone" => settings.tone = kv.next().unwrap_or("1") == "1",
                            _ => {}
                        }
                    }
                    Command::Settings(settings)
                }
                _ => continue,
            };
            if tx.send(command).is_err() {
                break;
            }
        }
        let _ = tx.send(Command::Shutdown);
    });
    rx
}

fn main() {
    let rx = reader();
    let mut settings = Settings::default();
    let mut timeline: Option<Timeline> = None;
    println!("{{\"event\":\"ready\"}}");
    let _ = io::stdout().flush();
    loop {
        let timeout = timeline
            .as_ref()
            .map(Timeline::timeout)
            .unwrap_or(Duration::from_secs(3600));
        match rx.recv_timeout(timeout) {
            Ok(Command::Start(text)) => {
                timeline = Some(Timeline::new(text, Instant::now(), &settings));
                emit(timeline.as_ref());
            }
            Ok(Command::Partial(text)) => {
                if let Some(active) = &mut timeline {
                    active.partial(text, Instant::now(), &settings);
                } else {
                    timeline = Some(Timeline::new(text, Instant::now(), &settings));
                }
                emit(timeline.as_ref());
            }
            Ok(Command::Stop) => {
                timeline = None;
                emit(None);
            }
            Ok(Command::Settings(next)) => {
                if let Some(active) = &mut timeline {
                    active.apply_settings(&settings, &next);
                }
                settings = next;
                emit(timeline.as_ref());
            }
            Ok(Command::Shutdown) | Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {
                if let Some(active) = &mut timeline {
                    if active.advance(Instant::now()) {
                        emit(timeline.as_ref());
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_monotonic_deadlines() {
        let now = Instant::now();
        let mut timeline = Timeline::new("你好。".into(), now, &Settings::default());
        assert!(timeline.advance(now));
        assert_eq!(timeline.visible_text(), "你");
        assert!(!timeline.advance(now + Duration::from_millis(44)));
        assert!(timeline.advance(now + Duration::from_millis(45)));
        assert_eq!(timeline.visible_text(), "你好");
        assert!(timeline.advance(now + Duration::from_millis(90)));
        assert_eq!(timeline.visible_text(), "你好。");
    }

    #[test]
    fn catches_up_after_long_lag() {
        let now = Instant::now();
        let mut timeline = Timeline::new("一段测试文本".into(), now, &Settings::default());
        assert!(timeline.advance(now + Duration::from_millis(1300)));
        assert_eq!(timeline.visible_text(), "一段测试文本");
    }

    #[test]
    fn partial_keeps_only_stable_prefix() {
        let now = Instant::now();
        let settings = Settings::default();
        let mut timeline = Timeline::new("欢迎来到".into(), now, &settings);
        timeline.advance(now + Duration::from_millis(100));
        timeline.partial(
            "欢迎来玩".into(),
            now + Duration::from_millis(100),
            &settings,
        );
        assert_eq!(timeline.visible_text(), "欢迎来");
    }

    #[test]
    fn pinyin_resolves_phrases_and_preserves_character_alignment() {
        let settings = Settings::default();
        let text: Vec<_> = "银行行长🚀1,音乐行走".chars().collect();
        assert_eq!(
            caption_syllables(&text, &settings),
            [
                "yín", "háng", "háng", "zhǎng", "", "", "", "yīn", "yuè", "xíng", "zǒu"
            ]
        );
    }

    #[test]
    fn pinyin_uses_context_for_traditional_characters() {
        let text: Vec<_> = "銀行行長🚀，音樂".chars().collect();
        assert_eq!(
            caption_syllables(&text, &Settings::default()),
            ["yín", "háng", "háng", "zhǎng", "", "", "yīn", "yuè"]
        );
    }

    #[test]
    fn pinyin_uses_unrevealed_context_and_updates_after_partial() {
        let now = Instant::now();
        let settings = Settings::default();
        let mut timeline = Timeline::new("行走".into(), now, &settings);
        timeline.advance(now);
        assert_eq!(timeline.visible_syllables(), ["xíng"]);

        timeline.partial("行业".into(), now, &settings);
        assert_eq!(timeline.visible_text(), "行");
        assert_eq!(timeline.visible_syllables(), ["háng"]);

        let toneless = Settings {
            tone: false,
            ..settings.clone()
        };
        timeline.apply_settings(&settings, &toneless);
        assert_eq!(timeline.visible_syllables(), ["hang"]);

        let disabled = Settings {
            pinyin: false,
            ..toneless.clone()
        };
        timeline.apply_settings(&toneless, &disabled);
        assert!(timeline.visible_syllables().is_empty());
    }

    #[test]
    fn escapes_control_characters() {
        assert_eq!(escape_json("a\"\n\\b"), "a\\\"\\n\\\\b");
    }
}
