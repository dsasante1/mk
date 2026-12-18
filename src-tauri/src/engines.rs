//! Speech engines: the programs that turn a sentence into a WAV.
//!
//! There are two kinds, and every engine is one of them:
//!
//! - **command**: run once per sentence. The sentence goes in on stdin as one
//!   line; `{voice}`, `{text}` and `{output}` in the arguments are filled in;
//!   the WAV is the `{output}` file, or stdout when there is no `{output}`.
//!   piper is the built-in one.
//! - **server**: started once and kept running, so a large model loads once
//!   rather than once a sentence. It reads one JSON object per line on stdin
//!   and answers each with one line on stdout:
//!
//!   ```text
//!   {"op":"voices"}                                   → {"voices":["a","b"],"default":"a"}
//!   {"op":"say","text":"…","voice":"a","output":"…"}  → {"ok":true}
//!   ```
//!
//!   Any answer with an `"error"` string is a failure. A voice may also be
//!   `{"id":"a","name":"A"}`. Kokoro is the built-in one, through the helper
//!   in `kokoro_server.py`; one more needs only an entry in `settings.json`.
//!
//! The webview plays what comes back, as before; nothing here plays audio.

use crate::settings::{engine_specs, EngineSpec, Settings};
use crate::speech::{expand_tilde, find_piper, find_voices, is_program, voice_dirs};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// One sentence is short; this only has to catch an engine that hangs. The
/// first sentence from a server also waits for its model to load.
const SAY_TIMEOUT: Duration = Duration::from_secs(120);
/// Listing voices starts a server, which may be slow the first time.
const VOICES_TIMEOUT: Duration = Duration::from_secs(30);
/// Lines of an engine's stderr kept for its error messages.
const STDERR_KEEP: usize = 20;
const KOKORO_HELPER: &str = include_str!("kokoro_server.py");
/// Ids the app itself uses; `system` is the webview's own speech.
const RESERVED: [&str; 3] = ["system", "piper", "kokoro"];
/// Kokoro's model files, best first, when none is named in Settings.
const KOKORO_MODELS: [&str; 3] = ["kokoro-v1.0.onnx", "kokoro-v1.0.fp16.onnx", "kokoro-v1.0.int8.onnx"];

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Voice {
    /// What the engine is given: a model path for piper, a name for others.
    pub id: String,
    /// The name to show, e.g. `en_US-ryan-high` or `af_heart`.
    pub name: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub id: String,
    pub name: String,
    /// The program in use, if one was found.
    pub program: Option<String>,
    /// Why the engine cannot be used, if it cannot.
    pub problem: Option<String>,
    pub voices: Vec<Voice>,
    /// The voice the engine suggests, for "Automatic".
    pub default_voice: Option<String>,
}

#[derive(Serialize, Debug)]
pub struct Info {
    pub engines: Vec<EngineInfo>,
}

/// What the engines need from Settings, copied out so no lock is held while
/// a program runs.
pub struct Config {
    dir: PathBuf,
    piper: String,
    kokoro_python: String,
    kokoro_model: String,
    /// The engines added in `settings.json`, each with the id to show it
    /// under, or why its entry could not be read.
    custom: Vec<(String, Result<EngineSpec, String>)>,
}

impl Config {
    pub fn new(s: &Settings, dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
            piper: s.speech_piper.clone(),
            kokoro_python: s.speech_kokoro_python.clone(),
            kokoro_model: s.speech_kokoro_model.clone(),
            custom: engine_specs(&s.speech_engines),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Command,
    Server,
}

/// An engine that was found and can be run.
#[derive(Clone, Debug)]
struct Engine {
    id: String,
    name: String,
    kind: Kind,
    program: PathBuf,
    args: Vec<String>,
    cwd: Option<PathBuf>,
    /// Voices fixed by configuration. `None`: found on disk (piper) or asked
    /// for (a server).
    voices: Option<Vec<Voice>>,
    piper: bool,
}

// ------------------------------------------------------------ finding them

fn piper(cfg: &Config) -> Result<Engine, String> {
    let program = find_piper(&cfg.piper).ok_or_else(|| {
        if cfg.piper.trim().is_empty() { "piper is not installed".to_string() } else { format!("no piper program at {}", cfg.piper.trim()) }
    })?;
    Ok(Engine {
        id: "piper".into(),
        name: "piper".into(),
        kind: Kind::Command,
        program,
        args: ["--model", "{voice}", "--output_file", "{output}"].map(String::from).to_vec(),
        cwd: None,
        voices: None,
        piper: true,
    })
}

/// The Python of a virtual environment.
fn venv_python(venv: &Path) -> PathBuf {
    if cfg!(windows) { venv.join("Scripts").join("python.exe") } else { venv.join("bin").join("python") }
}

/// The first of `names` in `dir`, else the first file whose name starts with
/// `prefix` and ends with `suffix`.
fn first_file(dir: &Path, names: &[&str], prefix: &str, suffix: &str) -> Option<PathBuf> {
    if let Some(p) = names.iter().map(|n| dir.join(n)).find(|p| p.is_file()) {
        return Some(p);
    }
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file() && p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(prefix) && n.ends_with(suffix))
        })
        .collect();
    found.sort();
    found.into_iter().next()
}

fn kokoro(cfg: &Config) -> Result<Engine, String> {
    let home = cfg.dir.join("kokoro");
    let python_set = cfg.kokoro_python.trim();
    let python = if python_set.is_empty() { venv_python(&home.join(".venv")) } else { expand_tilde(python_set) };
    let model_set = cfg.kokoro_model.trim();
    let model = if model_set.is_empty() { first_file(&home, &KOKORO_MODELS, "kokoro", ".onnx") } else { Some(expand_tilde(model_set)) };
    if python_set.is_empty() && model_set.is_empty() && !home.is_dir() {
        return Err("Kokoro is not installed".into());
    }
    if !is_program(&python) {
        return Err(format!("no Python at {}", python.display()));
    }
    let model = model.filter(|m| m.is_file()).ok_or_else(|| match model_set {
        "" => format!("no Kokoro model in {}", home.display()),
        m => format!("no Kokoro model at {m}"),
    })?;
    let dir = model.parent().unwrap_or(Path::new(".")).to_path_buf();
    let voices = first_file(&dir, &["voices-v1.0.bin"], "voices", ".bin")
        .ok_or_else(|| format!("no voices file (voices-v1.0.bin) beside {}", model.display()))?;
    Ok(Engine {
        id: "kokoro".into(),
        name: "Kokoro".into(),
        kind: Kind::Server,
        program: python,
        args: vec!["-c".into(), KOKORO_HELPER.into(), model.to_string_lossy().into(), voices.to_string_lossy().into()],
        // Python puts the working folder first on its import path, so it is
        // the model's own folder rather than wherever mk was started.
        cwd: Some(dir),
        voices: None,
        piper: false,
    })
}

fn valid_id(id: &str) -> bool {
    id.len() >= 2 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// A program by path, or by name on `PATH`.
fn find_program(name: &str) -> Option<PathBuf> {
    let p = expand_tilde(name.trim());
    if p.components().count() > 1 || name.contains('/') || name.contains('\\') {
        return is_program(&p).then_some(p);
    }
    let path = std::env::var_os("PATH")?;
    let names: Vec<String> = if cfg!(windows) && Path::new(name).extension().is_none() {
        vec![format!("{name}.exe"), name.to_string()]
    } else {
        vec![name.to_string()]
    };
    std::env::split_paths(&path).flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| is_program(p))
}

fn custom(spec: &EngineSpec, cfg: &Config) -> Result<Engine, String> {
    let kind = match spec.kind.as_str() {
        "command" => Kind::Command,
        "server" => Kind::Server,
        other => return Err(format!("kind must be \"command\" or \"server\", not {other:?}")),
    };
    let (first, rest) = spec.command.split_first().ok_or("it has no command")?;
    let program = find_program(first).ok_or_else(|| format!("{first} was not found"))?;
    let voices = if !spec.voices.is_empty() {
        Some(spec.voices.iter().map(|v| Voice { id: v.clone(), name: v.clone() }).collect())
    } else if kind == Kind::Command {
        Some(vec![Voice { id: String::new(), name: "Default".into() }])
    } else {
        None
    };
    Ok(Engine {
        id: spec.id.clone(),
        name: if spec.name.trim().is_empty() { spec.id.clone() } else { spec.name.trim().to_string() },
        kind,
        program,
        args: rest.to_vec(),
        cwd: Some(cfg.dir.clone()),
        voices,
        piper: false,
    })
}

/// Every engine in the order Settings offers them: piper, Kokoro, then the
/// ones added in `settings.json`. Each is the engine or why it cannot run.
fn all(cfg: &Config) -> Vec<(String, String, Result<Engine, String>)> {
    let mut out = vec![("piper".to_string(), "piper".to_string(), piper(cfg)), ("kokoro".to_string(), "Kokoro".to_string(), kokoro(cfg))];
    let mut seen: Vec<String> = RESERVED.iter().map(|s| s.to_string()).collect();
    for (label, spec) in &cfg.custom {
        let spec = match spec {
            Ok(spec) => spec,
            Err(why) => {
                seen.push(label.clone());
                out.push((label.clone(), label.clone(), Err(why.clone())));
                continue;
            }
        };
        let name = if spec.name.trim().is_empty() { spec.id.clone() } else { spec.name.trim().to_string() };
        let engine = if !valid_id(&spec.id) {
            Err(format!("id {:?} must be two or more letters, digits, - or _", spec.id))
        } else if seen.contains(&spec.id) {
            Err(format!("id {:?} is already taken", spec.id))
        } else {
            custom(spec, cfg)
        };
        seen.push(spec.id.clone());
        out.push((spec.id.clone(), name, engine));
    }
    out
}

fn resolve(cfg: &Config, id: &str) -> Result<Engine, String> {
    all(cfg)
        .into_iter()
        .find(|(i, _, _)| i == id)
        .map(|(_, _, e)| e)
        .unwrap_or_else(|| Err(format!("there is no speech engine {id:?}")))
}

/// Every engine, with its voices or the reason it cannot be used.
pub fn info(cfg: &Config, servers: &Servers) -> Info {
    let engines = all(cfg)
        .into_iter()
        .map(|(id, name, engine)| {
            let mut out = EngineInfo { id, name, program: None, problem: None, voices: Vec::new(), default_voice: None };
            match engine {
                Err(why) => out.problem = Some(why),
                Ok(e) => {
                    out.program = Some(e.program.to_string_lossy().to_string());
                    let voices = if e.piper {
                        Ok((find_voices(&voice_dirs(&cfg.dir, Some(&e.program))), None))
                    } else if let Some(v) = &e.voices {
                        Ok((v.clone(), None))
                    } else {
                        servers.voices(&e)
                    };
                    match voices {
                        Ok((v, _)) if v.is_empty() => out.problem = Some("no voices found".into()),
                        Ok((v, d)) => {
                            out.voices = v;
                            out.default_voice = d;
                        }
                        Err(why) => out.problem = Some(why),
                    }
                }
            }
            out
        })
        .collect();
    Info { engines }
}

// ----------------------------------------------------------------- speaking

static CLIP: AtomicU64 = AtomicU64::new(0);

fn temp_wav() -> PathBuf {
    std::env::temp_dir().join(format!("mk-speech-{}-{}.wav", std::process::id(), CLIP.fetch_add(1, Ordering::Relaxed)))
}

/// One utterance as WAV bytes from engine `id` in `voice`.
///
/// The text is sent as a single line: piper treats each line as its own
/// utterance, and a sentence that wrapped in the source should still be read
/// as one.
pub fn say(cfg: &Config, servers: &Servers, id: &str, voice: &str, text: &str) -> Result<Vec<u8>, String> {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.is_empty() {
        return Err("nothing to say".into());
    }
    let e = resolve(cfg, id)?;
    if e.piper {
        let model = Path::new(voice);
        if model.extension().is_none_or(|x| x != "onnx") || !model.is_file() {
            return Err(format!("{voice} is not a piper voice"));
        }
    } else if let Some(voices) = &e.voices {
        // Only a voice the configuration lists reaches the command line.
        if !voices.iter().any(|v| v.id == voice) {
            return Err(format!("{voice:?} is not one of {}'s voices", e.name));
        }
    }
    match e.kind {
        Kind::Command => run_command(&e, voice, &line),
        Kind::Server => servers.say(&e, voice, &line),
    }
}

/// Fill `{voice}`, `{text}` and `{output}` in one pass, so a sentence that
/// happens to contain `{output}` is left as it is.
fn fill(template: &str, voice: &str, text: &str, output: &str) -> String {
    let mut out = String::new();
    let mut rest = template;
    while let Some(at) = rest.find('{') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let mut hit = false;
        for (key, value) in [("{voice}", voice), ("{text}", text), ("{output}", output)] {
            if let Some(after) = rest.strip_prefix(key) {
                out.push_str(value);
                rest = after;
                hit = true;
                break;
            }
        }
        if !hit {
            out.push('{');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}

fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashing up per sentence
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// The last few lines of `text`, for an error message.
fn tail(text: &str) -> String {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    lines[lines.len().saturating_sub(3)..].join(" ")
}

fn run_command(e: &Engine, voice: &str, line: &str) -> Result<Vec<u8>, String> {
    let out = temp_wav();
    let out_s = out.to_string_lossy().to_string();
    let to_file = e.args.iter().any(|a| a.contains("{output}"));
    let mut cmd = Command::new(&e.program);
    cmd.args(e.args.iter().map(|a| fill(a, voice, line, &out_s)));
    if let Some(d) = &e.cwd {
        cmd.current_dir(d);
    }
    cmd.stdin(Stdio::piped()).stdout(if to_file { Stdio::null() } else { Stdio::piped() }).stderr(Stdio::piped());
    no_window(&mut cmd);
    let result = (|| {
        let mut child = cmd.spawn().map_err(|err| format!("{}: {err}", e.program.display()))?;
        if let Some(mut stdin) = child.stdin.take() {
            // An engine that takes its text as an argument may never read
            // stdin and exit first; that is not a failure.
            let _ = stdin.write_all(line.as_bytes()).and_then(|_| stdin.write_all(b"\n"));
        }
        // Read the pipes on their own threads so a chatty engine cannot fill
        // one and stall while we wait.
        let mut stderr = child.stderr.take();
        let errs = std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(p) = stderr.as_mut() {
                let _ = p.read_to_string(&mut s);
            }
            s
        });
        let mut stdout = child.stdout.take();
        let outs = std::thread::spawn(move || {
            let mut b = Vec::new();
            if let Some(p) = stdout.as_mut() {
                let _ = p.read_to_end(&mut b);
            }
            b
        });
        let deadline = Instant::now() + SAY_TIMEOUT;
        let status = loop {
            if let Some(s) = child.try_wait().map_err(|err| err.to_string())? {
                break s;
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{} took too long", e.name));
            }
            std::thread::sleep(Duration::from_millis(15));
        };
        let err = errs.join().unwrap_or_default();
        let bytes = outs.join().unwrap_or_default();
        if !status.success() {
            return Err(format!("{} failed: {}", e.name, tail(&err)));
        }
        if to_file {
            std::fs::read(&out).map_err(|err| format!("{} wrote no audio: {err}", e.name))
        } else if bytes.is_empty() {
            Err(format!("{} wrote no audio", e.name))
        } else {
            Ok(bytes)
        }
    })();
    let _ = std::fs::remove_file(&out);
    result
}

// ------------------------------------------------------------------ servers

/// What can go wrong talking to a server: it answered with an error, or the
/// conversation itself broke and the process has to go.
enum Fail {
    Answer(String),
    Broken(String),
}

struct Server {
    name: String,
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<String>,
    stderr: Arc<Mutex<VecDeque<String>>>,
    voices: Option<(Vec<Voice>, Option<String>)>,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Server {
    fn start(e: &Engine) -> Result<Self, String> {
        let mut cmd = Command::new(&e.program);
        cmd.args(&e.args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(d) = &e.cwd {
            cmd.current_dir(d);
        }
        no_window(&mut cmd);
        let mut child = cmd.spawn().map_err(|err| format!("{}: {err}", e.program.display()))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let kept = Arc::new(Mutex::new(VecDeque::new()));
        let k = kept.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                let Ok(line) = line else { break };
                let mut k = k.lock().unwrap_or_else(|p| p.into_inner());
                k.push_back(line);
                while k.len() > STDERR_KEEP {
                    k.pop_front();
                }
            }
        });
        Ok(Self { name: e.name.clone(), child, stdin, lines, stderr: kept, voices: None })
    }

    /// Why the process went away, from the last of what it said on stderr.
    fn died(&mut self) -> String {
        // Give the stderr thread a moment to catch the last lines.
        let until = Instant::now() + Duration::from_millis(500);
        while Instant::now() < until && matches!(self.child.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(20));
        }
        std::thread::sleep(Duration::from_millis(30));
        let text: Vec<String> = self.stderr.lock().unwrap_or_else(|p| p.into_inner()).iter().cloned().collect();
        match tail(&text.join("\n")) {
            t if t.is_empty() => format!("{} stopped", self.name),
            t => format!("{} stopped: {t}", self.name),
        }
    }

    fn request(&mut self, req: &Value, timeout: Duration) -> Result<Value, Fail> {
        // Anything left from an answer that came too late is not ours.
        while self.lines.try_recv().is_ok() {}
        if writeln!(self.stdin, "{req}").and_then(|_| self.stdin.flush()).is_err() {
            return Err(Fail::Broken(self.died()));
        }
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.lines.recv_timeout(left) {
                Ok(line) if line.trim().is_empty() => continue,
                Ok(line) => {
                    let v: Value = serde_json::from_str(&line)
                        .map_err(|_| Fail::Broken(format!("{} said something that is not JSON: {}", self.name, line.chars().take(120).collect::<String>())))?;
                    return match v.get("error") {
                        Some(err) => Err(Fail::Answer(format!("{}: {}", self.name, err.as_str().map(String::from).unwrap_or_else(|| err.to_string())))),
                        None => Ok(v),
                    };
                }
                Err(RecvTimeoutError::Timeout) => {
                    let _ = self.child.kill();
                    return Err(Fail::Broken(format!("{} took too long", self.name)));
                }
                Err(RecvTimeoutError::Disconnected) => return Err(Fail::Broken(self.died())),
            }
        }
    }
}

fn parse_voices(v: &Value) -> Vec<Voice> {
    let Some(list) = v.get("voices").and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|x| match x {
            Value::String(s) => Some(Voice { id: s.clone(), name: s.clone() }),
            Value::Object(o) => {
                let id = o.get("id")?.as_str()?.to_string();
                let name = o.get("name").and_then(Value::as_str).unwrap_or(&id).to_string();
                Some(Voice { id, name })
            }
            _ => None,
        })
        .collect()
}

struct Running {
    /// The command it was started with; a change in Settings starts a new one.
    key: Vec<String>,
    alive: Arc<AtomicBool>,
    server: Arc<Mutex<Server>>,
}

/// The servers running, one per engine, started when first needed. A server
/// answers one request at a time, and waiting requests go in no set order:
/// the webview asks for the sentence it needs now on its own, then the next
/// ones one by one (`ClipEngine` in `src/speech-engine.ts`).
#[derive(Default)]
pub struct Servers {
    running: Mutex<HashMap<String, Running>>,
}

impl Servers {
    fn get(&self, e: &Engine) -> Result<(Arc<Mutex<Server>>, Arc<AtomicBool>), String> {
        let key: Vec<String> = std::iter::once(e.program.to_string_lossy().to_string()).chain(e.args.iter().cloned()).collect();
        let mut map = self.running.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(r) = map.get(&e.id) {
            if r.key == key && r.alive.load(Ordering::SeqCst) {
                return Ok((r.server.clone(), r.alive.clone()));
            }
        }
        // Gone, or started with other settings: the old one is stopped when
        // the last request still using it lets go.
        map.remove(&e.id);
        let server = Arc::new(Mutex::new(Server::start(e)?));
        let alive = Arc::new(AtomicBool::new(true));
        map.insert(e.id.clone(), Running { key, alive: alive.clone(), server: server.clone() });
        Ok((server, alive))
    }

    fn ask(&self, e: &Engine, req: &Value, timeout: Duration) -> Result<Value, String> {
        let (server, alive) = self.get(e)?;
        let mut s = server.lock().unwrap_or_else(|p| p.into_inner());
        s.request(req, timeout).map_err(|f| match f {
            Fail::Answer(m) => m,
            Fail::Broken(m) => {
                alive.store(false, Ordering::SeqCst);
                m
            }
        })
    }

    fn voices(&self, e: &Engine) -> Result<(Vec<Voice>, Option<String>), String> {
        let (server, alive) = self.get(e)?;
        let mut s = server.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(v) = &s.voices {
            return Ok(v.clone());
        }
        match s.request(&json!({ "op": "voices" }), VOICES_TIMEOUT) {
            Ok(v) => {
                let got = (parse_voices(&v), v.get("default").and_then(Value::as_str).map(String::from));
                s.voices = Some(got.clone());
                Ok(got)
            }
            Err(Fail::Answer(m)) => Err(m),
            Err(Fail::Broken(m)) => {
                alive.store(false, Ordering::SeqCst);
                Err(m)
            }
        }
    }

    fn say(&self, e: &Engine, voice: &str, line: &str) -> Result<Vec<u8>, String> {
        let out = temp_wav();
        let result = self
            .ask(e, &json!({ "op": "say", "text": line, "voice": voice, "output": out.to_string_lossy() }), SAY_TIMEOUT)
            .and_then(|_| std::fs::read(&out).map_err(|err| format!("{} wrote no audio: {err}", e.name)));
        let _ = std::fs::remove_file(&out);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mk-engines-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[cfg(unix)]
    fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
        let p = dir.join(name);
        // Written by a child `sh`, never opened for writing here: a write fd in
        // this process leaks into any other test thread's fork, and running the
        // file then fails with "Text file busy".
        let mut sh = Command::new("sh")
            .args(["-c", r#"cat > "$1" && chmod 755 "$1""#, "sh"])
            .arg(&p)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        sh.stdin.take().unwrap().write_all(format!("#!/bin/sh\n{body}").as_bytes()).unwrap();
        assert!(sh.wait().unwrap().success());
        p
    }

    fn cfg(dir: &Path, piper: &str, custom: Vec<EngineSpec>) -> Config {
        let custom = custom.into_iter().map(|s| (s.id.clone(), Ok(s))).collect();
        Config { dir: dir.to_path_buf(), piper: piper.into(), kokoro_python: String::new(), kokoro_model: String::new(), custom }
    }

    fn spec(id: &str, kind: &str, command: &[&str], voices: &[&str]) -> EngineSpec {
        EngineSpec {
            id: id.into(),
            name: String::new(),
            kind: kind.into(),
            command: command.iter().map(|s| s.to_string()).collect(),
            voices: voices.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn fill_replaces_each_placeholder_once() {
        assert_eq!(fill("-v {voice} -w {output}", "en", "hi", "/t.wav"), "-v en -w /t.wav");
        assert_eq!(fill("{text}", "en", "say {output} {", "/t.wav"), "say {output} {");
        assert_eq!(fill("{nope}{", "v", "t", "o"), "{nope}{");
    }

    #[test]
    fn only_a_voice_model_is_accepted_by_piper() {
        let d = scratch("model");
        let not_voice = d.join("notes.md");
        std::fs::write(&not_voice, b"x").unwrap();
        // Any program will do as piper: the voice is refused before it runs.
        // The test binary itself exists on every platform; /bin/true does not.
        let stand_in = std::env::current_exe().unwrap();
        let c = cfg(&d, stand_in.to_str().unwrap(), vec![]);
        let err = say(&c, &Servers::default(), "piper", not_voice.to_str().unwrap(), "hello").unwrap_err();
        assert!(err.contains("not a piper voice"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn piper_gets_one_line_and_its_file_comes_back() {
        // A stand-in piper: writes what it read on stdin to --output_file.
        let d = scratch("fake-piper");
        let piper = script(&d, "piper", "while [ $# -gt 0 ]; do [ \"$1\" = --output_file ] && out=$2; shift; done\ncat > \"$out\"\n");
        let model = d.join("v.onnx");
        std::fs::write(&model, b"x").unwrap();
        let c = cfg(&d, piper.to_str().unwrap(), vec![]);
        let bytes = say(&c, &Servers::default(), "piper", model.to_str().unwrap(), "Two\nlines  of text").unwrap();
        assert_eq!(String::from_utf8(bytes).unwrap(), "Two lines of text\n");
    }

    #[cfg(unix)]
    #[test]
    fn a_command_engine_fills_its_arguments_or_reads_stdout() {
        let d = scratch("command");
        let to_file = script(&d, "to-file", "printf '%s|%s' \"$1\" \"$2\" > \"$3\"\n");
        let to_stdout = script(&d, "to-stdout", "cat\n");
        let c = cfg(
            &d,
            "/no/piper",
            vec![
                spec("filer", "command", &[to_file.to_str().unwrap(), "{voice}", "{text}", "{output}"], &["en", "fr"]),
                spec("piped", "command", &[to_stdout.to_str().unwrap()], &[]),
            ],
        );
        let s = Servers::default();
        assert_eq!(say(&c, &s, "filer", "fr", "Bonjour  tout").unwrap(), b"fr|Bonjour tout");
        assert!(say(&c, &s, "filer", "--evil", "x").unwrap_err().contains("not one of"));
        assert_eq!(say(&c, &s, "piped", "", "Hello").unwrap(), b"Hello\n");
    }

    #[cfg(unix)]
    #[test]
    fn a_failing_command_reports_its_last_words() {
        let d = scratch("fails");
        let bad = script(&d, "bad", "echo 'model missing' >&2\nexit 3\n");
        let c = cfg(&d, "", vec![spec("bad", "command", &[bad.to_str().unwrap()], &[])]);
        let err = say(&c, &Servers::default(), "bad", "", "x").unwrap_err();
        assert!(err.contains("model missing"), "{err}");
    }

    #[test]
    fn bad_and_duplicate_engines_are_reported_not_used() {
        let d = scratch("ids");
        let c = cfg(
            &d,
            "/no/piper",
            vec![
                spec("kokoro", "command", &["sh"], &[]),
                spec("x", "command", &["sh"], &[]),
                spec("ok-1", "telepathy", &["sh"], &[]),
                spec("ok-2", "command", &["/no/such/program"], &[]),
                spec("ok-3", "command", &["sh"], &[]),
                spec("ok-3", "command", &["sh"], &[]),
            ],
        );
        let info = info(&c, &Servers::default());
        let problems: Vec<(&str, Option<&str>)> = info.engines.iter().map(|e| (e.id.as_str(), e.problem.as_deref())).collect();
        assert!(problems[0].1.unwrap().contains("no piper program"));
        assert_eq!(problems[1].1, Some("Kokoro is not installed"));
        assert!(problems[2].1.unwrap().contains("already taken"));
        assert!(problems[3].1.unwrap().contains("two or more"));
        assert!(problems[4].1.unwrap().contains("kind must be"));
        assert!(problems[5].1.unwrap().contains("was not found"));
        assert_eq!(problems[6], ("ok-3", None));
        assert!(problems[7].1.unwrap().contains("already taken"));
        assert_eq!(info.engines[6].voices, vec![Voice { id: String::new(), name: "Default".into() }]);
    }

    #[test]
    fn an_unreadable_entry_is_reported_and_the_rest_still_work() {
        let d = scratch("unreadable");
        let mut s = Settings::default();
        s.speech_piper = "/no/piper".into();
        s.speech_engines = json!([{ "id": "broken", "kind": "command", "command": "sh" }, { "id": "fine", "kind": "command", "command": ["sh"] }]);
        let info = info(&Config::new(&s, &d), &Servers::default());
        let broken = info.engines.iter().find(|e| e.id == "broken").unwrap();
        assert!(broken.problem.as_deref().unwrap().contains("not a valid engine"), "{broken:?}");
        let fine = info.engines.iter().find(|e| e.id == "fine").unwrap();
        assert_eq!(fine.problem, None, "{fine:?}");
    }

    #[test]
    fn kokoro_is_found_in_the_settings_folder() {
        let d = scratch("kokoro");
        let c = cfg(&d, "", vec![]);
        assert_eq!(kokoro(&c).unwrap_err(), "Kokoro is not installed");
        let home = d.join("kokoro");
        std::fs::create_dir_all(&home).unwrap();
        assert!(kokoro(&c).unwrap_err().starts_with("no Python at"));
        #[cfg(unix)]
        {
            let bin = home.join(".venv/bin");
            std::fs::create_dir_all(&bin).unwrap();
            script(&bin, "python", "");
            assert!(kokoro(&c).unwrap_err().starts_with("no Kokoro model in"));
            std::fs::write(home.join("kokoro-v1.0.int8.onnx"), b"x").unwrap();
            assert!(kokoro(&c).unwrap_err().starts_with("no voices file"));
            std::fs::write(home.join("voices-v1.0.bin"), b"x").unwrap();
            std::fs::write(home.join("kokoro-v1.0.onnx"), b"x").unwrap();
            let e = kokoro(&c).unwrap();
            assert_eq!(e.kind, Kind::Server);
            assert_eq!(e.args[2], home.join("kokoro-v1.0.onnx").to_string_lossy());
            assert_eq!(e.args[3], home.join("voices-v1.0.bin").to_string_lossy());
        }
    }

    /// A server in sh: lists two voices, and "says" by writing the text to
    /// the output file. `boom` as the text makes it answer with an error, and
    /// `die` makes it exit.
    #[cfg(unix)]
    const SH_SERVER: &str = r#"
while IFS= read -r line; do
  case "$line" in
    *'"op":"voices"'*) echo '{"voices":["b",{"id":"a","name":"Ay"}],"default":"a"}' ;;
    *'"text":"boom"'*) echo '{"error":"no such word"}' ;;
    *'"text":"die"'*) echo 'dying' >&2; exit 1 ;;
    *'"op":"say"'*)
      out=$(printf '%s' "$line" | sed 's/.*"output":"\([^"]*\)".*/\1/')
      printf '%s' "$line" | sed 's/.*"text":"\([^"]*\)".*/\1/' > "$out"
      echo '{"ok":true}' ;;
  esac
done
"#;

    #[cfg(unix)]
    #[test]
    fn a_server_is_started_once_and_restarted_when_it_dies() {
        let d = scratch("server");
        let prog = script(&d, "srv", SH_SERVER);
        let c = cfg(&d, "/no/piper", vec![spec("srv", "server", &[prog.to_str().unwrap()], &[])]);
        let s = Servers::default();
        let i = info(&c, &s);
        let e = &i.engines[2];
        assert_eq!(e.problem, None);
        assert_eq!(e.voices, vec![Voice { id: "b".into(), name: "b".into() }, Voice { id: "a".into(), name: "Ay".into() }]);
        assert_eq!(e.default_voice.as_deref(), Some("a"));
        assert_eq!(say(&c, &s, "srv", "a", "Hello there").unwrap(), b"Hello there");
        let pid = s.running.lock().unwrap()["srv"].server.lock().unwrap().child.id();
        assert_eq!(say(&c, &s, "srv", "a", "Again").unwrap(), b"Again");
        assert_eq!(s.running.lock().unwrap()["srv"].server.lock().unwrap().child.id(), pid, "kept running");
        assert_eq!(say(&c, &s, "srv", "a", "boom").unwrap_err(), "srv: no such word");
        assert_eq!(say(&c, &s, "srv", "a", "die").unwrap_err(), "srv stopped: dying");
        assert_eq!(say(&c, &s, "srv", "a", "Back").unwrap(), b"Back");
        assert_ne!(s.running.lock().unwrap()["srv"].server.lock().unwrap().child.id(), pid, "restarted");
    }

    /// The real helper, with stand-ins for kokoro_onnx and numpy beside it:
    /// listing voices must not load the model; the first sentence does.
    #[cfg(unix)]
    #[test]
    fn the_kokoro_helper_loads_its_model_only_to_speak() {
        let Some(python) = find_program("python3") else { return };
        let d = scratch("kokoro-lazy");
        let marker = d.join("loaded");
        std::fs::write(
            d.join("kokoro_onnx.py"),
            format!(
                "class Kokoro:\n    def __init__(self, model, voices):\n        open({:?}, 'w').close()\n    def create(self, *a, **k):\n        raise RuntimeError('stand-in')\n",
                marker.to_str().unwrap()
            ),
        )
        .unwrap();
        std::fs::write(
            d.join("numpy.py"),
            "class _Z:\n    files = ['af_heart', 'bf_emma']\n    def __enter__(self): return self\n    def __exit__(self, *a): return False\ndef load(path): return _Z()\n",
        )
        .unwrap();
        let command = [python.to_str().unwrap(), "-c", KOKORO_HELPER, "model.onnx", "voices.bin"];
        let c = cfg(&d, "/no/piper", vec![spec("lazy", "server", &command, &[])]);
        let s = Servers::default();
        let i = info(&c, &s);
        let e = i.engines.iter().find(|e| e.id == "lazy").unwrap();
        assert_eq!(e.problem, None, "{e:?}");
        assert_eq!(e.default_voice.as_deref(), Some("af_heart"));
        std::thread::sleep(Duration::from_millis(300));
        assert!(!marker.exists(), "listing voices loaded the model");
        assert!(say(&c, &s, "lazy", "af_heart", "Hello").unwrap_err().contains("stand-in"));
        assert!(marker.exists(), "speaking did not load the model");
    }

    /// Against a real Kokoro in the settings folder: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn real_kokoro_lists_voices_and_speaks() {
        let c = cfg(&crate::settings::dir(), "", vec![]);
        let s = Servers::default();
        let i = info(&c, &s);
        let k = i.engines.iter().find(|e| e.id == "kokoro").unwrap();
        assert_eq!(k.problem, None, "{k:?}");
        assert!(k.voices.iter().any(|v| v.id == "af_heart"));
        let started = Instant::now();
        let wav = say(&c, &s, "kokoro", "bf_emma", "The first sentence waits for the model.").unwrap();
        let first = started.elapsed();
        let again = Instant::now();
        let wav2 = say(&c, &s, "kokoro", "af_heart", "The second one does not.").unwrap();
        eprintln!("first {first:?}, second {:?}, {} and {} bytes", again.elapsed(), wav.len(), wav2.len());
        assert_eq!(&wav[..4], b"RIFF");
        assert!(say(&c, &s, "kokoro", "zz_nobody", "Hello.").unwrap_err().contains("not found"));
    }
}
