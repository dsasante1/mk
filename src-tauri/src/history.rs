//! The Claude panel's saved history: `assist-history.json` in the settings
//! folder, kept only while Settings → Claude → "Keep a history" is on.
//!
//! Each entry is one finished request: when, what kind, the document's name
//! (not its path), the selected text, the question and the answer. The text
//! sent around the selection for context is not kept. Fields are cut to a
//! bound and the list to [`MAX`] entries, newest first.
//!
//! The file holds document text, so it is created readable by the user
//! alone. It is read and rewritten on every change rather than held in
//! memory, so two mk processes add to it rather than overwrite each other.
//! Like the settings file it tolerates anything: an entry that does not
//! parse is dropped, the rest survive, and keys a newer build wrote are kept.

use crate::settings::{load_list_for_write, write_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Writers go one at a time: each reads the file, changes it and writes it
/// back (through one temporary file), and the commands that call them run on
/// Tauri's thread pool, so two at once would lose one's change.
static WRITE: Mutex<()> = Mutex::new(());

pub const FILE: &str = "assist-history.json";
/// Entries kept, newest first.
pub const MAX: usize = 100;
/// Characters kept of a selection or question, and of an answer.
const MAX_QUOTE: usize = 4_000;
const MAX_ANSWER: usize = 40_000;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Entry {
    /// Unique within the file; the panel makes it.
    pub id: String,
    /// Milliseconds since 1970.
    pub time: f64,
    /// `ask`, `explain`, `define`, a rewrite (`clearer`, `edit`, …) or `document`.
    pub action: String,
    /// The document's file name, as the panel showed it.
    pub doc: String,
    pub selection: String,
    pub question: String,
    pub answer: String,
    /// What became of a suggestion: `accepted`, `applied 2 of 3`, … Empty for an answer.
    pub outcome: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn cut(s: &mut String, max: usize) {
    if let Some((at, _)) = s.char_indices().nth(max) {
        s.truncate(at);
        s.push('…');
    }
}

impl Entry {
    fn bounded(mut self) -> Self {
        cut(&mut self.doc, 260);
        cut(&mut self.selection, MAX_QUOTE);
        cut(&mut self.question, MAX_QUOTE);
        cut(&mut self.answer, MAX_ANSWER);
        cut(&mut self.outcome, 100);
        self
    }
}

fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// The saved entries, newest first; nothing for a missing or unreadable file.
pub fn load(dir: &Path) -> Vec<Entry> {
    let Ok(text) = std::fs::read_to_string(path(dir)) else { return Vec::new() };
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    list.into_iter().filter_map(|v| serde_json::from_value::<Entry>(v).ok()).filter(|e| !e.id.is_empty()).collect()
}

/// The list a writer starts from: see [`load_list_for_write`] — an unreadable
/// file is an error, a damaged one is kept aside, never silently replaced.
fn load_for_write(dir: &Path) -> Result<Vec<Entry>, String> {
    let list = load_list_for_write(&path(dir))?;
    Ok(list.into_iter().filter_map(|v| serde_json::from_value::<Entry>(v).ok()).filter(|e| !e.id.is_empty()).collect())
}

fn save(dir: &Path, list: &[Entry]) -> Result<(), String> {
    let file = path(dir);
    // Made private before anything is in it: `write_atomic` carries an
    // existing file's permissions over to the new one.
    #[cfg(unix)]
    if !file.exists() {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&file)
            .map_err(|e| format!("{}: {e}", file.display()))?;
    }
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    write_atomic(&file, text.as_bytes())
}

/// Put `entry` first, replacing one with the same id, and keep [`MAX`].
pub fn add(dir: &Path, entry: Entry) -> Result<(), String> {
    let _one_at_a_time = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let entry = entry.bounded();
    let mut list = load_for_write(dir)?;
    list.retain(|e| e.id != entry.id);
    list.insert(0, entry);
    list.truncate(MAX);
    save(dir, &list)
}

/// Record what became of a suggestion. An entry no longer in the file is let be.
pub fn set_outcome(dir: &Path, id: &str, outcome: &str) -> Result<(), String> {
    let _one_at_a_time = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_for_write(dir)?;
    let Some(e) = list.iter_mut().find(|e| e.id == id) else { return Ok(()) };
    e.outcome = outcome.to_string();
    cut(&mut e.outcome, 100);
    save(dir, &list)
}

/// Forget everything: the file is removed, not emptied.
pub fn clear(dir: &Path) -> Result<(), String> {
    let _one_at_a_time = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    match std::fs::remove_file(path(dir)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{}: {e}", path(dir).display())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mk-history-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn entry(id: &str) -> Entry {
        Entry { id: id.into(), time: 1.0, action: "explain".into(), answer: format!("answer {id}"), ..Default::default() }
    }

    #[test]
    fn newest_first_replacing_by_id_and_capped() {
        let d = scratch("cap");
        for i in 0..MAX + 5 {
            add(&d, entry(&i.to_string())).unwrap();
        }
        add(&d, Entry { answer: "again".into(), ..entry("103") }).unwrap();
        let got = load(&d);
        assert_eq!(got.len(), MAX);
        assert_eq!(got[0].id, "103");
        assert_eq!(got[0].answer, "again");
        assert_eq!(got.iter().filter(|e| e.id == "103").count(), 1);
        assert!(!got.iter().any(|e| e.id == "0"), "the oldest should have gone");
    }

    #[test]
    fn a_bad_entry_costs_only_itself_and_unknown_keys_survive() {
        let d = scratch("bad");
        std::fs::write(path(&d), r#"[{"id":"a","time":"not a number"},{"id":"b","answer":"kept","later":7},{"answer":"no id"}]"#).unwrap();
        let got = load(&d);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].id, "b");
        add(&d, entry("c")).unwrap();
        let text = std::fs::read_to_string(path(&d)).unwrap();
        assert!(text.contains("\"later\": 7"), "{text}");
    }

    #[test]
    fn garbage_or_nothing_is_empty() {
        let d = scratch("garbage");
        assert!(load(&d).is_empty());
        std::fs::write(path(&d), "{ not json").unwrap();
        assert!(load(&d).is_empty());
        add(&d, entry("x")).unwrap();
        assert_eq!(load(&d).len(), 1);
    }

    #[test]
    fn long_fields_are_cut() {
        let d = scratch("cut");
        add(&d, Entry { selection: "é".repeat(MAX_QUOTE + 50), answer: "a".repeat(MAX_ANSWER * 2), ..entry("x") }).unwrap();
        let e = &load(&d)[0];
        assert_eq!(e.selection.chars().count(), MAX_QUOTE + 1);
        assert_eq!(e.answer.chars().count(), MAX_ANSWER + 1);
    }

    #[test]
    fn outcome_is_recorded_and_clear_removes_the_file() {
        let d = scratch("outcome");
        add(&d, entry("x")).unwrap();
        set_outcome(&d, "x", "accepted").unwrap();
        set_outcome(&d, "gone", "accepted").unwrap();
        assert_eq!(load(&d)[0].outcome, "accepted");
        clear(&d).unwrap();
        assert!(!path(&d).exists());
        clear(&d).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("private");
        add(&d, entry("x")).unwrap();
        add(&d, entry("y")).unwrap();
        let mode = std::fs::metadata(path(&d)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn a_damaged_file_is_kept_aside_not_overwritten() {
        let d = scratch("damaged");
        std::fs::write(path(&d), b"[{\"id\": \"half-writ").unwrap();
        add(&d, entry("new")).unwrap();
        assert_eq!(load(&d).len(), 1);
        let kept: Vec<_> = std::fs::read_dir(&d).unwrap().filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".bak")).collect();
        assert_eq!(kept.len(), 1, "the damaged file is kept");
        assert_eq!(std::fs::read(kept[0].path()).unwrap(), b"[{\"id\": \"half-writ");
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_file_is_an_error_and_left_alone() {
        // A file mk may not read: the write must not go ahead as if the list
        // were empty (a rename would replace it whatever its permissions).
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("unreadable");
        std::fs::write(path(&d), b"[]").unwrap();
        std::fs::set_permissions(path(&d), std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read(path(&d)).is_ok() {
            return; // running as root: permissions do not stop reads
        }
        let got = add(&d, entry("new"));
        std::fs::set_permissions(path(&d), std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(got.is_err());
        assert_eq!(std::fs::read(path(&d)).unwrap(), b"[]");
    }
}
