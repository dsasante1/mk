//! The Claude panel's conversations: `assist-chats.json` in the settings
//! folder, kept while Settings → Claude → "Keep conversations" is on (the
//! default), so a conversation carries on after mk restarts.
//!
//! Each conversation holds what the panel drew (`messages`: your messages,
//! Claude's answers and what became of its suggestions) and what the next
//! request is told (`turns`, the transcript `assist-text.ts` sends). The text
//! sent around the selection for context is not kept. Fields are cut to a
//! bound, each conversation to its newest [`MAX_ITEMS`] messages and turns,
//! and the file to [`MAX`] conversations, most recently used first.
//!
//! The file holds document text, so it is created readable by the user
//! alone. It is read and rewritten on every change rather than held in
//! memory, so two mk processes add to it rather than overwrite each other.
//! It tolerates anything: a conversation that does not parse is dropped, the
//! rest survive, and keys a newer build wrote are kept.

use crate::settings::{load_list_for_write, write_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Writers go one at a time: each reads the file, changes it and writes it
/// back (through one temporary file), and the commands that call them run on
/// Tauri's thread pool, so two at once would lose one's change.
static WRITE: Mutex<()> = Mutex::new(());

pub const FILE: &str = "assist-chats.json";
/// Conversations kept, most recently used first.
pub const MAX: usize = 50;
/// Messages (and transcript turns) kept per conversation, newest last.
pub const MAX_ITEMS: usize = 200;
/// Characters kept of one message or turn.
const MAX_TEXT: usize = 40_000;

/// One message as the panel shows it, or one transcript turn.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Item {
    /// `you` or `claude`.
    pub role: String,
    pub text: String,
    /// For a message: what it was about (an excerpt of the selection).
    pub ctx: String,
    /// For a message: a line below Claude's answer (a suggestion's fate, an error).
    pub note: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Chat {
    /// Unique within the file; the panel makes it.
    pub id: String,
    pub title: String,
    /// When it was last added to, in milliseconds since 1970.
    pub time: f64,
    /// The document's file name when it was last added to.
    pub doc: String,
    pub messages: Vec<Item>,
    pub turns: Vec<Item>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn cut(s: &mut String, max: usize) {
    if let Some((at, _)) = s.char_indices().nth(max) {
        s.truncate(at);
        s.push('…');
    }
}

fn bound_items(list: &mut Vec<Item>) {
    if list.len() > MAX_ITEMS {
        list.drain(..list.len() - MAX_ITEMS);
    }
    for it in list.iter_mut() {
        cut(&mut it.role, 20);
        cut(&mut it.text, MAX_TEXT);
        cut(&mut it.ctx, 600);
        cut(&mut it.note, 600);
    }
}

impl Chat {
    fn bounded(mut self) -> Self {
        cut(&mut self.title, 200);
        cut(&mut self.doc, 260);
        bound_items(&mut self.messages);
        bound_items(&mut self.turns);
        self
    }
}

fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

/// The saved conversations, most recent first; nothing for a missing or unreadable file.
pub fn load(dir: &Path) -> Vec<Chat> {
    let Ok(text) = std::fs::read_to_string(path(dir)) else { return Vec::new() };
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    list.into_iter().filter_map(|v| serde_json::from_value::<Chat>(v).ok()).filter(|c| !c.id.is_empty()).collect()
}

/// The list a writer starts from: see [`load_list_for_write`] — an unreadable
/// file is an error, a damaged one is kept aside, never silently replaced.
fn load_for_write(dir: &Path) -> Result<Vec<Chat>, String> {
    let list = load_list_for_write(&path(dir))?;
    Ok(list.into_iter().filter_map(|v| serde_json::from_value::<Chat>(v).ok()).filter(|c| !c.id.is_empty()).collect())
}

fn save(dir: &Path, list: &[Chat]) -> Result<(), String> {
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
    let text = serde_json::to_string(list).map_err(|e| e.to_string())?;
    write_atomic(&file, text.as_bytes())
}

/// Save `chat` first, replacing the one with its id, and keep [`MAX`].
pub fn put(dir: &Path, chat: Chat) -> Result<(), String> {
    let _one_at_a_time = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let chat = chat.bounded();
    let mut list = load_for_write(dir)?;
    list.retain(|c| c.id != chat.id);
    list.insert(0, chat);
    list.truncate(MAX);
    save(dir, &list)
}

/// Forget one conversation. One no longer in the file is let be.
pub fn delete(dir: &Path, id: &str) -> Result<(), String> {
    let _one_at_a_time = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_for_write(dir)?;
    let before = list.len();
    list.retain(|c| c.id != id);
    if list.len() == before {
        return Ok(());
    }
    save(dir, &list)
}

/// Forget them all: the file is removed, not emptied.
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
        let d = std::env::temp_dir().join(format!("mk-chats-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn item(role: &str, text: &str) -> Item {
        Item { role: role.into(), text: text.into(), ..Default::default() }
    }

    fn chat(id: &str) -> Chat {
        Chat {
            id: id.into(), title: format!("chat {id}"), time: 1.0, doc: "notes.md".into(),
            messages: vec![item("you", "Explain this"), item("claude", "It means…")],
            turns: vec![item("you", "Explain this"), item("claude", "It means…")],
            ..Default::default()
        }
    }

    #[test]
    fn a_conversation_survives_a_restart_whole() {
        let d = scratch("whole");
        let c = Chat { messages: vec![Item { ctx: "the selection".into(), note: "Suggested edit: accepted".into(), ..item("you", "do it") }], ..chat("a") };
        put(&d, c.clone()).unwrap();
        assert_eq!(load(&d), vec![c]);
    }

    #[test]
    fn most_recent_first_replacing_by_id_and_capped() {
        let d = scratch("cap");
        for i in 0..MAX + 5 {
            put(&d, chat(&i.to_string())).unwrap();
        }
        put(&d, Chat { title: "again".into(), ..chat("10") }).unwrap();
        let got = load(&d);
        assert_eq!(got.len(), MAX);
        assert_eq!(got[0].id, "10");
        assert_eq!(got[0].title, "again");
        assert_eq!(got.iter().filter(|c| c.id == "10").count(), 1);
        assert!(!got.iter().any(|c| c.id == "0"), "the oldest should have gone");
    }

    #[test]
    fn a_long_conversation_keeps_its_newest_messages() {
        let d = scratch("long");
        let many: Vec<Item> = (0..MAX_ITEMS + 10).map(|i| item("you", &i.to_string())).collect();
        put(&d, Chat { messages: many.clone(), turns: many, ..chat("x") }).unwrap();
        let c = &load(&d)[0];
        assert_eq!(c.messages.len(), MAX_ITEMS);
        assert_eq!(c.messages[0].text, "10");
        assert_eq!(c.turns.last().unwrap().text, (MAX_ITEMS + 9).to_string());
        put(&d, Chat { messages: vec![item("claude", &"é".repeat(MAX_TEXT + 5))], ..chat("y") }).unwrap();
        assert_eq!(load(&d)[0].messages[0].text.chars().count(), MAX_TEXT + 1);
    }

    #[test]
    fn a_bad_conversation_costs_only_itself_and_unknown_keys_survive() {
        let d = scratch("bad");
        std::fs::write(path(&d), r#"[{"id":"a","messages":"not a list"},{"id":"b","title":"kept","later":7},{"title":"no id"}]"#).unwrap();
        let got = load(&d);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].id, "b");
        put(&d, chat("c")).unwrap();
        let text = std::fs::read_to_string(path(&d)).unwrap();
        assert!(text.contains("\"later\":7"), "{text}");
    }

    #[test]
    fn garbage_or_nothing_is_empty() {
        let d = scratch("garbage");
        assert!(load(&d).is_empty());
        std::fs::write(path(&d), "{ not json").unwrap();
        assert!(load(&d).is_empty());
        put(&d, chat("x")).unwrap();
        assert_eq!(load(&d).len(), 1);
    }

    #[test]
    fn delete_and_clear() {
        let d = scratch("delete");
        put(&d, chat("x")).unwrap();
        put(&d, chat("y")).unwrap();
        delete(&d, "x").unwrap();
        delete(&d, "gone").unwrap();
        assert_eq!(load(&d).iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["y"]);
        clear(&d).unwrap();
        assert!(!path(&d).exists());
        clear(&d).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let d = scratch("private");
        put(&d, chat("x")).unwrap();
        put(&d, chat("y")).unwrap();
        let mode = std::fs::metadata(path(&d)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn a_damaged_file_is_kept_aside_not_overwritten() {
        let d = scratch("damaged");
        std::fs::write(path(&d), b"[{\"id\": \"half-writ").unwrap();
        put(&d, chat("new")).unwrap();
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
        let got = put(&d, chat("new"));
        std::fs::set_permissions(path(&d), std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(got.is_err());
        assert_eq!(std::fs::read(path(&d)).unwrap(), b"[]");
    }
}
