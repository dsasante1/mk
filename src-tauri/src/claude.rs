//! Claude Code, as the assistant behind Ctrl+J.
//!
//! mk does not talk to Anthropic itself and holds no key. It runs the `claude`
//! program the user already has, signed in the way they signed it in, so the
//! account, the plan and the credentials are all Claude Code's business:
//!
//! - **Asking**: `claude -p` with the prompt on stdin and `stream-json` on
//!   stdout, read a line at a time. Every tool is turned off (`--tools ""`),
//!   no MCP server is started, no settings file is read (so no hooks run) and
//!   nothing is kept as a session. It runs in an empty folder of its own, so
//!   no project's `CLAUDE.md` is picked up. A document opened from a download
//!   folder is not trusted, and with no tools the worst text inside it can do
//!   is steer the answer, which the user reads before anything is applied.
//! - **The account**: `claude auth status --json`, which names the login.
//!   `CLAUDE_CONFIG_DIR` in Settings picks another one; it is the whole
//!   difference between two Claude Code accounts.
//! - **Signing in**: `claude auth login`, which prints a URL, opens the
//!   browser and waits on stdin for the code. Pipes carry that fine, provided
//!   stdin stays open for the whole wait: closed, the CLI sees EOF and hangs.
//!
//! Credentials are never read or written here.

use crate::settings::Settings;
use crate::speech::{expand_tilde, home, is_program};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

/// A long answer from a slow model, with room to spare; past this it is stuck.
const ASK_TIMEOUT: Duration = Duration::from_secs(180);
/// `auth status` reads a file and prints it.
const STATUS_TIMEOUT: Duration = Duration::from_secs(20);
/// A browser sign-in waits on a person, but not forever.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// How long the CLI gets to exit on its own after printing its result.
const EXIT_GRACE: Duration = Duration::from_secs(3);
/// Lines of stderr kept for an error message.
const STDERR_KEEP: usize = 20;

/// No settings file is read, so no hooks run and no `CLAUDE.md` is loaded. The
/// account check passes the same, so it judges the credentials an ask will
/// actually have: an API key or provider set only in Claude Code's settings
/// files is not used by mk, and the label must not claim otherwise.
const NO_SETTINGS: [&str; 2] = ["--setting-sources", ""];

/// What `claude -p` is run with, besides the system prompt and the model.
const ASK_ARGS: [&str; 11] = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--disable-slash-commands",
    // The system prompt goes in a file, never an argument: it has line
    // breaks, and Windows refuses those in the arguments of a `.cmd` program,
    // which is what npm installs Claude Code as there.
    "--system-prompt-file",
];

/// Variables a running Claude Code session sets for its own children. mk
/// launched from inside one (a terminal in a Claude Code session, say) would
/// otherwise hand them on, and the CLI it starts would take itself for a part
/// of that session. `CLAUDE_CONFIG_DIR` is not here: inherited, it is the
/// account the user is working as, which is the right default.
const SESSION_VARS: [&str; 14] = [
    "CLAUDECODE",
    "CLAUDE_CODE_EXECUTABLE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS",
];

/// What the assistant needs from Settings, copied out so no lock is held
/// while the program runs.
pub struct Config {
    program: String,
    config_dir: String,
    model: String,
}

impl Config {
    pub fn new(s: &Settings) -> Self {
        Self {
            program: s.claude_program.trim().to_string(),
            config_dir: s.claude_config_dir.trim().to_string(),
            model: s.claude_model.trim().to_string(),
        }
    }
}

// ------------------------------------------------------------ finding it

fn names() -> &'static [&'static str] {
    // npm installs a `.cmd` shim on Windows; the native installer an `.exe`.
    if cfg!(windows) { &["claude.exe", "claude.cmd"] } else { &["claude"] }
}

/// Where Claude Code is put besides `PATH`. An app started from a desktop
/// launcher often has a shorter `PATH` than a terminal, and `~/.local/bin`
/// (the native installer's choice) is the folder most often missing from it.
fn usual_places(home: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(h) = home {
        for dir in [".local/bin", ".claude/local", ".npm-global/bin", ".bun/bin", ".volta/bin"] {
            for n in names() {
                out.push(h.join(dir).join(n));
            }
        }
    }
    if let Some(appdata) = std::env::var_os("APPDATA").filter(|v| !v.is_empty()) {
        out.push(PathBuf::from(appdata).join("npm").join("claude.cmd"));
    }
    out.push(PathBuf::from("/usr/local/bin/claude"));
    out.push(PathBuf::from("/opt/homebrew/bin/claude"));
    out
}

pub fn find_claude(setting: &str) -> Result<PathBuf, String> {
    let setting = setting.trim();
    if !setting.is_empty() {
        let p = expand_tilde(setting);
        return if is_program(&p) { Ok(p) } else { Err(format!("no claude program at {setting}")) };
    }
    let on_path = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .flat_map(|d| names().iter().map(move |n| d.join(n)));
    on_path
        .chain(usual_places(home().as_deref()))
        .find(|p| is_program(p))
        .ok_or_else(|| "Claude Code is not installed: no `claude` program on PATH".to_string())
}

fn command(cfg: &Config, program: &Path) -> Command {
    let mut cmd = Command::new(program);
    for v in SESSION_VARS {
        cmd.env_remove(v);
    }
    if !cfg.config_dir.is_empty() {
        cmd.env("CLAUDE_CONFIG_DIR", expand_tilde(&cfg.config_dir));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> JoinHandle<String> {
    std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_string(&mut s);
        }
        s
    })
}

/// Run to the end, or kill it at `timeout`. Success, stdout, stderr.
fn run_within(mut cmd: Command, timeout: Duration) -> Result<(bool, String, String), String> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let out = drain(child.stdout.take());
    let err = drain(child.stderr.take());
    let started = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        if started.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("claude did not answer within {} seconds", timeout.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(40));
    };
    Ok((status.success(), out.join().unwrap_or_default(), err.join().unwrap_or_default()))
}

// ------------------------------------------------------------ the account

/// Who Claude Code is signed in as, or why it cannot be used.
#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The program in use, if one was found.
    pub program: Option<String>,
    /// Why it cannot be used, if it cannot.
    pub problem: Option<String>,
    pub logged_in: bool,
    /// `claude.ai` for a subscription login; other values for API keys and
    /// cloud providers, which the CLI decides by its own rules.
    pub auth_method: Option<String>,
    pub email: Option<String>,
    pub config_dir: Option<String>,
    /// `firstParty` is Anthropic; anything else (Bedrock, Vertex…) is where
    /// the environment sends requests instead.
    pub api_provider: Option<String>,
}

/// The fields of `claude auth status --json` worth showing. It prints JSON
/// whether or not anyone is signed in (and exits 1 when no one is), so the
/// text decides, not the exit code.
pub fn parse_status(text: &str) -> Option<Status> {
    let v: Value = serde_json::from_str(text.trim()).ok()?;
    let s = |k: &str| v.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_string);
    Some(Status {
        logged_in: v.get("loggedIn").and_then(Value::as_bool).unwrap_or(false),
        auth_method: s("authMethod"),
        email: s("email"),
        config_dir: s("configDirectory"),
        api_provider: s("apiProvider"),
        ..Default::default()
    })
}

pub fn status(cfg: &Config) -> Status {
    let program = match find_claude(&cfg.program) {
        Ok(p) => p,
        Err(e) => return Status { problem: Some(e), ..Default::default() },
    };
    let shown = Some(program.to_string_lossy().to_string());
    match run_within(status_command(cfg, &program), STATUS_TIMEOUT) {
        Ok((_, out, err)) => match parse_status(&out) {
            Some(s) => Status { program: shown, ..s },
            None => Status {
                program: shown,
                problem: Some(first_line(&err).unwrap_or("this claude does not report who is signed in; update Claude Code").to_string()),
                ..Default::default()
            },
        },
        Err(e) => Status { program: shown, problem: Some(e), ..Default::default() },
    }
}

fn status_command(cfg: &Config, program: &Path) -> Command {
    let mut cmd = command(cfg, program);
    cmd.args(NO_SETTINGS).args(["auth", "status", "--json"]);
    cmd
}

fn first_line(s: &str) -> Option<&str> {
    s.lines().map(str::trim).find(|l| !l.is_empty())
}

// ------------------------------------------------------------ asking

/// One piece of an answer, as it streams.
#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Event {
    /// More of the answer's text.
    Text { text: String },
    /// The CLI could not ask at all: `authentication_failed` when no one is
    /// signed in, `rate_limit` and others as it names them.
    Failed { code: String, message: String },
    /// The end. `result` is the whole answer, for a CLI that streamed none of it.
    Done {
        #[serde(rename = "isError")]
        is_error: bool,
        result: String,
        cost: Option<f64>,
    },
}

/// One line of `stream-json`, if it is one mk uses. Everything else (the
/// init line, rate-limit notices, message bookkeeping) is skipped, as is a
/// line that is not JSON: a newer CLI may print things this one does not know.
pub fn parse_line(line: &str) -> Option<Event> {
    let v: Value = serde_json::from_str(line).ok()?;
    match v.get("type")?.as_str()? {
        "stream_event" => {
            let e = &v["event"];
            if e["type"] == "content_block_delta" && e["delta"]["type"] == "text_delta" {
                Some(Event::Text { text: e["delta"]["text"].as_str()?.to_string() })
            } else {
                None
            }
        }
        // An ordinary assistant message repeats what the deltas said; only one
        // carrying an error is news.
        "assistant" => {
            let code = v.get("error")?.as_str()?.to_string();
            let message = v["message"]["content"]
                .as_array()
                .map(|parts| parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join(""))
                .unwrap_or_default();
            Some(Event::Failed { code, message })
        }
        "result" => Some(Event::Done {
            is_error: v["is_error"].as_bool().unwrap_or(false),
            result: v["result"].as_str().unwrap_or_default().to_string(),
            cost: v["total_cost_usd"].as_f64(),
        }),
        _ => None,
    }
}

struct Login {
    /// Which sign-in this is, so a superseded waiter knows the slot is no
    /// longer its own.
    token: u64,
    child: Child,
    /// Held for the whole wait: it is where the code goes, and dropping it
    /// early is an EOF the CLI answers by hanging.
    stdin: Option<ChildStdin>,
}

/// The programs running for the assistant, so they can be stopped.
#[derive(Default)]
pub struct Runs {
    asks: Mutex<HashMap<u32, Child>>,
    /// Asks stopped before their program was running, and when. Only touched
    /// with `asks` locked; an ask removes its own entry as it ends, and
    /// entries no ask came for are forgotten after [`CANCEL_KEEP`].
    cancelled: Mutex<HashMap<u32, Instant>>,
    login: Mutex<Option<Login>>,
    /// The last sign-in token handed out.
    logins: AtomicU64,
    /// Sign-ins with this token or lower were cancelled, even if they had not
    /// started their program yet.
    login_floor: AtomicU64,
}

/// How long a stop for an ask that has not started is kept waiting for it.
/// Long enough for the slowest start (an antivirus scanning the CLI first);
/// ids do not repeat within a session (the panel starts them at random), so a
/// stop kept this long cannot refuse an ask it was not meant for.
const CANCEL_KEEP: Duration = Duration::from_secs(300);

fn end(mut child: Child) {
    // On Windows an npm install runs through `claude.cmd`, so the child is
    // cmd.exe and the CLI is its child: kill the tree, not just the wrapper.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

impl Runs {
    /// Stop everything: the window is closing.
    pub fn stop_all(&self) {
        for (_, c) in self.asks.lock().unwrap().drain() {
            end(c);
        }
        self.cancel_login();
    }

    pub fn cancel(&self, id: u32) {
        let mut asks = self.asks.lock().unwrap();
        match asks.remove(&id) {
            Some(c) => end(c),
            // Not started yet: `ask` looks here as it registers the program.
            None => {
                let mut cancelled = self.cancelled.lock().unwrap();
                cancelled.retain(|_, at| at.elapsed() < CANCEL_KEEP);
                cancelled.insert(id, Instant::now());
            }
        }
    }

    /// Cancel every sign-in handed out so far, running or about to run.
    pub fn cancel_login(&self) {
        self.login_floor.fetch_max(self.logins.load(Ordering::SeqCst), Ordering::SeqCst);
        self.end_login();
    }

    /// End the sign-in in place if it is older than `token`: a newer one,
    /// started meanwhile, is left alone.
    fn end_older(&self, token: u64) {
        let mut slot = self.login.lock().unwrap();
        if slot.as_ref().is_some_and(|l| l.token < token) {
            if let Some(mut l) = slot.take() {
                drop(slot);
                drop(l.stdin.take());
                end(l.child);
            }
        }
    }

    /// End the sign-in that is running, if any.
    fn end_login(&self) {
        let taken = self.login.lock().unwrap().take();
        if let Some(mut l) = taken {
            drop(l.stdin.take());
            end(l.child);
        }
    }

    /// Put sign-in `token`'s program in place, unless it was cancelled or a
    /// newer sign-in is already there; then it is handed back to be ended.
    fn register_login(&self, login: Login) -> Result<(), Login> {
        let mut slot = self.login.lock().unwrap();
        let newer = slot.as_ref().is_some_and(|l| l.token > login.token);
        if login.token <= self.login_floor.load(Ordering::SeqCst) || newer {
            return Err(login);
        }
        if let Some(mut old) = slot.replace(login) {
            drop(slot);
            drop(old.stdin.take());
            end(old.child);
        }
        Ok(())
    }

    /// Cancel the sign-in only if it is still `token`'s.
    fn cancel_login_if(&self, token: u64) {
        let mut slot = self.login.lock().unwrap();
        if slot.as_ref().is_some_and(|l| l.token == token) {
            if let Some(mut l) = slot.take() {
                drop(slot);
                drop(l.stdin.take());
                end(l.child);
            }
        }
    }
}

fn ask_command(cfg: &Config, program: &Path, system_file: &Path) -> Command {
    let mut cmd = command(cfg, program);
    cmd.args(NO_SETTINGS).args(ASK_ARGS).arg(system_file);
    if !cfg.model.is_empty() {
        cmd.arg("--model").arg(&cfg.model);
    }
    cmd
}

/// A private, freshly made folder for one ask, removed when dropped. Made new
/// each time rather than reused, so no one else can have put files in it.
struct RequestDir(PathBuf);

impl RequestDir {
    fn new(id: u32) -> Result<Self, String> {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
        let dir = std::env::temp_dir().join(format!("mk-claude-{}-{id}-{nanos}", std::process::id()));
        create_new_private_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        Ok(Self(dir))
    }
}

impl Drop for RequestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Ask once, streaming the answer to `on`. Returns when the answer is complete;
/// an error is anything that kept it from being given at all, including being
/// cancelled (`"cancelled"`).
pub fn ask(cfg: &Config, runs: &Arc<Runs>, id: u32, system: &str, prompt: &str, on: &Channel<Event>) -> Result<(), String> {
    // However this ask ends, a stop that came for it is used up.
    struct Forget<'a>(&'a Runs, u32);
    impl Drop for Forget<'_> {
        fn drop(&mut self) {
            let _asks = self.0.asks.lock().unwrap();
            self.0.cancelled.lock().unwrap().remove(&self.1);
        }
    }
    let _forget = Forget(runs, id);
    let program = find_claude(&cfg.program)?;
    // A folder of this ask's own, readable by the user alone: it is the CLI's
    // working folder (empty but for the system prompt, so there are no
    // project instructions to find) and it is removed afterwards.
    let dir = RequestDir::new(id)?;
    let system_file = dir.0.join("system.txt");
    std::fs::write(&system_file, system).map_err(|e| format!("{}: {e}", system_file.display()))?;

    let mut cmd = ask_command(cfg, &program, &system_file);
    cmd.current_dir(&dir.0).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", program.display()))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or("claude has no stdout")?;
    let stderr = child.stderr.take();
    {
        let mut asks = runs.asks.lock().unwrap();
        if runs.cancelled.lock().unwrap().remove(&id).is_some_and(|at| at.elapsed() < CANCEL_KEEP) {
            drop(asks);
            end(child);
            return Err("cancelled".into());
        }
        asks.insert(id, child);
    }

    // The document goes on stdin, never in an argument: it can be long, and a
    // line starting with `-` must not reach the program as an option. Written
    // from a thread of its own so a full pipe cannot hold up the reading.
    let text = prompt.to_string();
    std::thread::spawn(move || {
        if let Some(mut s) = stdin {
            let _ = s.write_all(text.as_bytes());
        }
    });

    let tail: Arc<Mutex<VecDeque<String>>> = Arc::default();
    if let Some(err) = stderr {
        let tail = tail.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                let mut t = tail.lock().unwrap();
                if t.len() == STDERR_KEEP {
                    t.pop_front();
                }
                t.push_back(line);
            }
        });
    }

    let finished = Arc::new(AtomicBool::new(false));
    let timed_out = Arc::new(AtomicBool::new(false));
    {
        let (runs, finished, timed_out) = (runs.clone(), finished.clone(), timed_out.clone());
        std::thread::spawn(move || {
            let started = Instant::now();
            while !finished.load(Ordering::Relaxed) {
                if started.elapsed() > ASK_TIMEOUT {
                    timed_out.store(true, Ordering::Relaxed);
                    runs.cancel(id);
                    return;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        });
    }

    let mut answered = false;
    let mut done = false;
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        if let Some(ev) = parse_line(&line) {
            answered |= matches!(ev, Event::Done { .. } | Event::Failed { .. });
            done = matches!(ev, Event::Done { .. });
            let _ = on.send(ev);
        }
        // The result line is the end of the answer. A CLI that lingers after
        // it must not keep the answer waiting for its exit.
        if done {
            break;
        }
    }
    finished.store(true, Ordering::Relaxed);
    let child = runs.asks.lock().unwrap().remove(&id);
    // Gone from the map means someone else ended it: a cancel or the timeout.
    let status = child.map(|mut c| {
        if done {
            let grace = Instant::now();
            while grace.elapsed() < EXIT_GRACE {
                if let Ok(Some(s)) = c.try_wait() {
                    return Ok(s);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            end(c);
            return Err(std::io::Error::other("ended after its answer"));
        }
        c.wait()
    });
    if answered {
        return Ok(());
    }
    if timed_out.load(Ordering::Relaxed) {
        return Err(format!("Claude Code did not answer within {} seconds", ASK_TIMEOUT.as_secs()));
    }
    let Some(status) = status else { return Err("cancelled".into()) };
    let why = tail.lock().unwrap().iter().rev().find(|l| !l.trim().is_empty()).cloned();
    Err(match (why, status) {
        (Some(w), _) => w,
        (None, Ok(s)) => format!("claude stopped ({s}) without an answer"),
        (None, Err(e)) => e.to_string(),
    })
}

// ------------------------------------------------------------ signing in

impl Runs {
    /// Number a sign-in. Called as its request arrives, before any thread is
    /// started for it, so a cancel that comes after the click always counts.
    pub fn issue_login(&self) -> u64 {
        self.logins.fetch_add(1, Ordering::SeqCst) + 1
    }
}

/// Run `claude auth login` as sign-in `token` (from [`Runs::issue_login`]),
/// sending what it prints to `on` as it arrives, and return whether it
/// succeeded once it exits. The code the user pastes goes in through
/// [`login_code`] meanwhile.
pub fn login(cfg: &Config, runs: &Arc<Runs>, token: u64, on: &Channel<String>) -> Result<bool, String> {
    if token <= runs.login_floor.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    let program = find_claude(&cfg.program)?;
    if token <= runs.login_floor.load(Ordering::SeqCst) {
        return Err("cancelled".into());
    }
    // A second sign-in would race the first for the credentials file.
    runs.end_older(token);
    if !cfg.config_dir.is_empty() {
        // A fresh account's folder does not exist until something makes it,
        // and the CLI will not make one it was only pointed at.
        let dir = expand_tilde(&cfg.config_dir);
        create_private_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let mut cmd = command(cfg, &program);
    cmd.args(["auth", "login", "--claudeai"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // The rest of the environment is inherited on purpose: the CLI opens the
    // browser itself and needs DISPLAY or WAYLAND_DISPLAY to do it.
    let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", program.display()))?;
    let stdin = child.stdin.take();
    let pipes: [Option<Box<dyn Read + Send>>; 2] = [
        child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>),
        child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>),
    ];
    for mut pipe in pipes.into_iter().flatten() {
        let on = on.clone();
        // Bytes, not lines: the prompt for the code ends without a newline,
        // and that is exactly the moment the code box has to appear.
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n @ 1..) = pipe.read(&mut buf) {
                let _ = on.send(String::from_utf8_lossy(&buf[..n]).to_string());
            }
        });
    }
    // Cancelled while it was starting, or a newer sign-in got there first:
    // the newest wins, by token, not by which arrived last.
    if let Err(mut gone) = runs.register_login(Login { token, child, stdin }) {
        drop(gone.stdin.take());
        end(gone.child);
        return Err("cancelled".into());
    }

    // The login stays in place while it is waited on, so the code can reach it.
    let started = Instant::now();
    loop {
        {
            let mut slot = runs.login.lock().unwrap();
            // Gone, or another sign-in's now: this one was cancelled or superseded.
            let Some(l) = slot.as_mut().filter(|l| l.token == token) else { return Err("cancelled".into()) };
            if let Some(s) = l.child.try_wait().map_err(|e| e.to_string())? {
                slot.take();
                return Ok(s.success());
            }
        }
        if started.elapsed() > LOGIN_TIMEOUT {
            runs.cancel_login_if(token);
            return Err("the sign-in was not finished in time".into());
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

/// Answer the CLI's "paste the code" prompt.
pub fn login_code(runs: &Runs, code: &str) -> Result<(), String> {
    let code = code.trim();
    if code.is_empty() || code.contains(['\n', '\r']) {
        return Err("paste the code as one line".into());
    }
    let mut slot = runs.login.lock().unwrap();
    let l = slot.as_mut().ok_or("no sign-in is running")?;
    let stdin = l.stdin.as_mut().ok_or("the sign-in is no longer taking input")?;
    stdin
        .write_all(format!("{code}\n").as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|e| format!("could not send the code: {e}"))
}

/// Make a new folder, readable by its owner alone; fails if it exists.
fn create_new_private_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(dir)
    }
    #[cfg(not(unix))]
    std::fs::create_dir(dir)
}

/// Make a folder for credentials readable by its owner alone.
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_delta_is_text() {
        let line = r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Ephemeral means"}},"session_id":"x"}"#;
        assert_eq!(parse_line(line), Some(Event::Text { text: "Ephemeral means".into() }));
    }

    #[test]
    fn other_stream_events_and_unknown_lines_are_skipped() {
        assert_eq!(parse_line(r#"{"type":"stream_event","event":{"type":"message_start"}}"#), None);
        assert_eq!(parse_line(r#"{"type":"system","subtype":"init","tools":[]}"#), None);
        assert_eq!(parse_line(r#"{"type":"rate_limit_event"}"#), None);
        assert_eq!(parse_line("not json at all"), None);
        assert_eq!(parse_line(""), None);
    }

    #[test]
    fn an_ordinary_assistant_message_is_not_news() {
        let line = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hi"}]}}"#;
        assert_eq!(parse_line(line), None);
    }

    #[test]
    fn a_signed_out_cli_is_an_authentication_failure() {
        // As claude 2.1 prints it with an empty CLAUDE_CONFIG_DIR.
        let line = r#"{"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"Not logged in · Please run /login"}]},"error":"authentication_failed"}"#;
        assert_eq!(
            parse_line(line),
            Some(Event::Failed { code: "authentication_failed".into(), message: "Not logged in · Please run /login".into() })
        );
    }

    #[test]
    fn the_result_line_ends_it() {
        let line = r#"{"type":"result","subtype":"success","is_error":false,"result":"Ephemeral means short-lived.","total_cost_usd":0.0002}"#;
        assert_eq!(
            parse_line(line),
            Some(Event::Done { is_error: false, result: "Ephemeral means short-lived.".into(), cost: Some(0.0002) })
        );
    }

    #[test]
    fn status_reads_the_login() {
        let s = parse_status(
            r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","configDirectory":"/c","email":"you@example.com","subscriptionType":"max"}"#,
        )
        .unwrap();
        assert!(s.logged_in);
        assert_eq!(s.email.as_deref(), Some("you@example.com"));
        assert_eq!(s.auth_method.as_deref(), Some("claude.ai"));
        assert_eq!(s.config_dir.as_deref(), Some("/c"));
    }

    #[test]
    fn status_of_a_signed_out_cli() {
        let s = parse_status(r#"{"loggedIn":false,"authMethod":"none","configDirectory":"/tmp/x","loginExpiresAt":null}"#).unwrap();
        assert!(!s.logged_in);
        assert_eq!(s.email, None);
        assert!(parse_status("Usage: claude [options]").is_none(), "an old CLI's help text is not a status");
    }

    #[test]
    fn a_named_program_that_is_not_there_says_so() {
        let err = find_claude("/nowhere/at/all/claude").unwrap_err();
        assert!(err.contains("/nowhere/at/all/claude"), "{err}");
    }

    #[test]
    fn usual_places_include_the_native_installers_folder() {
        let places = usual_places(Some(Path::new("/home/u")));
        let want = Path::new("/home/u").join(".local/bin").join(names()[0]);
        assert!(places.contains(&want), "{places:?}");
    }

    #[test]
    fn a_session_child_is_not_mistaken_for_part_of_the_session() {
        let cfg = Config { program: String::new(), config_dir: "~/acct".into(), model: String::new() };
        let cmd = command(&cfg, Path::new("claude"));
        let envs: HashMap<_, _> = cmd.get_envs().map(|(k, v)| (k.to_string_lossy().to_string(), v.map(|v| v.to_os_string()))).collect();
        for v in SESSION_VARS {
            assert_eq!(envs.get(v), Some(&None), "{v} is passed on");
        }
        let dir = envs.get("CLAUDE_CONFIG_DIR").cloned().flatten().unwrap();
        assert!(!dir.to_string_lossy().starts_with('~'), "the account folder reaches the CLI unexpanded");
    }

    #[test]
    fn a_code_is_one_line() {
        let runs = Runs::default();
        assert!(login_code(&runs, "abc\ndef").unwrap_err().contains("one line"));
        assert!(login_code(&runs, "  ").is_err());
        assert_eq!(login_code(&runs, "abc").unwrap_err(), "no sign-in is running");
    }

    /// Against the real Claude Code, signed in: `cargo test -- --ignored`.
    /// Costs one short request on that account.
    #[test]
    #[ignore]
    fn real_claude_answers_and_streams() {
        let got: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = got.clone();
        let on: Channel<Event> = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(j) = body {
                sink.lock().unwrap().push(j);
            }
            Ok(())
        });
        let cfg = Config { program: String::new(), config_dir: String::new(), model: "haiku".into() };
        let runs = Arc::new(Runs::default());
        // A leading dash on stdin must arrive as text, not as an option.
        ask(&cfg, &runs, 1, "Reply with exactly the word: pong", "-p --help\nping", &on).unwrap();
        let got = got.lock().unwrap().join("\n");
        assert!(got.contains(r#""kind":"text""#), "nothing streamed: {got}");
        assert!(got.contains(r#""kind":"done""#), "no end: {got}");
        assert!(got.to_lowercase().contains("pong"), "{got}");
    }

    fn cfg_for(program: &Path) -> Config {
        Config { program: program.to_string_lossy().to_string(), config_dir: String::new(), model: "haiku".into() }
    }

    /// A stand-in for claude: a shell script that ignores its arguments.
    #[cfg(unix)]
    fn fake_claude(tag: &str, body: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("mk-fake-claude-{tag}-{}", std::process::id()));
        // Written by a child `sh`, never opened for writing here: a write fd in
        // this process leaks into any test thread's fork, and running the file
        // then fails with "Text file busy".
        let mut sh = Command::new("sh")
            .args(["-c", r#"cat > "$1" && chmod 755 "$1""#, "sh"])
            .arg(&p)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        sh.stdin.take().unwrap().write_all(format!("#!/bin/sh\n{body}\n").as_bytes()).unwrap();
        assert!(sh.wait().unwrap().success());
        p
    }

    fn args_of(cmd: &Command) -> Vec<String> {
        cmd.get_args().map(|a| a.to_string_lossy().to_string()).collect()
    }

    #[test]
    fn ask_arguments_have_no_line_breaks() {
        // Windows refuses \r and \n in the arguments of a .cmd program (npm's
        // claude.cmd), so the multi-line system prompt must not be one.
        let cmd = ask_command(&cfg_for(Path::new("claude")), Path::new("claude"), Path::new("/tmp/x/system.txt"));
        let args = args_of(&cmd);
        assert!(args.iter().all(|a| !a.contains(['\n', '\r'])), "{args:?}");
        let at = args.iter().position(|a| a == "--system-prompt-file").expect("no --system-prompt-file");
        assert_eq!(args[at + 1], "/tmp/x/system.txt");
        assert!(!args.iter().any(|a| a == "--system-prompt"), "{args:?}");
    }

    #[test]
    fn status_is_checked_the_way_asks_run() {
        // Credentials set only in Claude Code's settings files are not used by
        // an ask, so the account check must not count them either.
        let cfg = cfg_for(Path::new("claude"));
        let ask = args_of(&ask_command(&cfg, Path::new("claude"), Path::new("s")));
        let status = args_of(&status_command(&cfg, Path::new("claude")));
        let sources = |a: &[String]| a.iter().position(|x| x == "--setting-sources").map(|i| a[i + 1].clone());
        assert_eq!(sources(&ask), Some(String::new()));
        assert_eq!(sources(&status), sources(&ask), "status {status:?} vs ask {ask:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_superseded_sign_in_leaves_the_new_one_alone() {
        let prog = fake_claude("login", "exec sleep 30");
        let cfg = Arc::new(cfg_for(&prog));
        let runs = Arc::new(Runs::default());
        let (c1, r1) = (cfg.clone(), runs.clone());
        let first = std::thread::spawn(move || { let t = r1.issue_login(); login(&c1, &r1, t, &Channel::new(|_| Ok(()))) });
        std::thread::sleep(Duration::from_millis(300));
        let (c2, r2) = (cfg.clone(), runs.clone());
        let second = std::thread::spawn(move || { let t = r2.issue_login(); login(&c2, &r2, t, &Channel::new(|_| Ok(()))) });
        assert_eq!(first.join().unwrap(), Err("cancelled".to_string()));
        // Give the first waiter's loop every chance to touch the second login.
        std::thread::sleep(Duration::from_millis(500));
        {
            let mut slot = runs.login.lock().unwrap();
            let l = slot.as_mut().expect("the newer sign-in was taken away");
            assert_eq!(l.token, 2);
            assert!(l.child.try_wait().unwrap().is_none(), "the newer sign-in was ended");
        }
        runs.cancel_login();
        assert_eq!(second.join().unwrap(), Err("cancelled".to_string()));
        let _ = std::fs::remove_file(&prog);
    }

    #[cfg(unix)]
    fn sleeper() -> Login {
        let mut child = Command::new("sleep").arg("30").stdin(Stdio::piped()).spawn().unwrap();
        let stdin = child.stdin.take();
        Login { token: 0, child, stdin }
    }

    #[cfg(unix)]
    #[test]
    fn a_sign_in_cancelled_before_it_registers_is_ended() {
        let runs = Runs::default();
        let token = runs.logins.fetch_add(1, Ordering::SeqCst) + 1;
        // Esc while `claude auth login` is still starting.
        runs.cancel_login();
        let refused = runs.register_login(Login { token, ..sleeper() });
        assert!(refused.is_err(), "a cancelled sign-in took the slot");
        if let Err(mut l) = refused { drop(l.stdin.take()); end(l.child); }
        assert!(runs.login.lock().unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn an_older_sign_in_registering_late_does_not_replace_a_newer_one() {
        let runs = Runs::default();
        runs.logins.store(2, Ordering::SeqCst);
        assert!(runs.register_login(Login { token: 2, ..sleeper() }).is_ok());
        let refused = runs.register_login(Login { token: 1, ..sleeper() });
        assert!(refused.is_err(), "the older sign-in replaced the newer");
        if let Err(mut l) = refused { drop(l.stdin.take()); end(l.child); }
        assert_eq!(runs.login.lock().unwrap().as_ref().map(|l| l.token), Some(2));
        runs.cancel_login();
    }

    #[cfg(unix)]
    #[test]
    fn starting_a_sign_in_ends_only_older_ones() {
        let runs = Runs::default();
        runs.logins.store(2, Ordering::SeqCst);
        assert!(runs.register_login(Login { token: 2, ..sleeper() }).is_ok());
        // An older sign-in, slow to start, must not end the newer one.
        runs.end_older(1);
        assert_eq!(runs.login.lock().unwrap().as_ref().map(|l| l.token), Some(2));
        runs.end_older(3);
        assert!(runs.login.lock().unwrap().is_none());
    }

    #[test]
    fn a_sign_in_cancelled_after_its_click_never_starts_claude() {
        // The click numbers the sign-in; Esc comes before its thread runs.
        // Pointed at a program that is not there, the answer shows how far it
        // got: "cancelled" before looking, "no claude program" if it went on.
        let runs = Arc::new(Runs::default());
        let token = runs.issue_login();
        runs.cancel_login();
        let r = login(&cfg_for(Path::new("/nowhere/claude")), &runs, token, &Channel::new(|_| Ok(())));
        assert_eq!(r, Err("cancelled".to_string()));
        assert!(runs.login.lock().unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_stale_stop_does_not_refuse_a_later_ask() {
        let prog = fake_claude("stale", r#"echo '{"type":"result","is_error":false,"result":"ok"}'"#);
        let runs = Arc::new(Runs::default());
        // A stop recorded long ago, for an ask that ended (or never came).
        runs.cancelled.lock().unwrap().insert(21, Instant::now() - CANCEL_KEEP - Duration::from_secs(1));
        let r = ask(&cfg_for(&prog), &runs, 21, "sys", "hi", &Channel::new(|_| Ok(())));
        let _ = std::fs::remove_file(&prog);
        assert_eq!(r, Ok(()));
        assert!(runs.cancelled.lock().unwrap().is_empty(), "the ask did not clear its stop");
    }

    #[test]
    fn stops_for_asks_that_never_come_are_forgotten() {
        let runs = Runs::default();
        runs.cancelled.lock().unwrap().insert(1, Instant::now() - CANCEL_KEEP - Duration::from_secs(1));
        runs.cancel(2);
        let left: Vec<u32> = runs.cancelled.lock().unwrap().keys().copied().collect();
        assert_eq!(left, vec![2]);
    }

    #[cfg(unix)]
    #[test]
    fn a_stop_before_the_program_starts_still_stops_it() {
        let prog = fake_claude("early-stop", "exec sleep 30");
        let runs = Arc::new(Runs::default());
        runs.cancel(9);
        let started = Instant::now();
        let r = ask(&cfg_for(&prog), &runs, 9, "sys", "hi", &Channel::new(|_| Ok(())));
        let _ = std::fs::remove_file(&prog);
        assert_eq!(r, Err("cancelled".to_string()));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(runs.asks.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn an_answer_ends_at_its_result_line() {
        // A CLI that prints its result and then lingers.
        let prog = fake_claude(
            "linger",
            r#"echo '{"type":"result","is_error":false,"result":"ok","total_cost_usd":0}'; exec sleep 30"#,
        );
        let runs = Arc::new(Runs::default());
        let started = Instant::now();
        let r = ask(&cfg_for(&prog), &runs, 3, "sys", "hi", &Channel::new(|_| Ok(())));
        let _ = std::fs::remove_file(&prog);
        assert_eq!(r, Ok(()));
        assert!(started.elapsed() < Duration::from_secs(10), "waited {:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[test]
    fn each_ask_runs_in_a_private_folder_that_is_removed() {
        // The fake reports its working folder's mode and the system prompt it was given.
        let prog = fake_claude(
            "cwd",
            r#"m=$(stat -c %a . 2>/dev/null || stat -f %Lp .); printf '{"type":"result","is_error":false,"result":"%s %s %s"}\n' "$m" "$(head -n 1 system.txt)" "$PWD""#,
        );
        let got: Arc<Mutex<Vec<String>>> = Arc::default();
        let sink = got.clone();
        let on: Channel<Event> = Channel::new(move |b| {
            if let tauri::ipc::InvokeResponseBody::Json(j) = b { sink.lock().unwrap().push(j); }
            Ok(())
        });
        ask(&cfg_for(&prog), &Arc::new(Runs::default()), 4, "line one\nline two", "hi", &on).unwrap();
        let _ = std::fs::remove_file(&prog);
        let out = got.lock().unwrap().join("");
        let v: Value = serde_json::from_str(&out).unwrap();
        let result = v["result"].as_str().unwrap().to_string();
        let mut parts = result.splitn(2, ' ');
        assert_eq!(parts.next(), Some("700"), "{result}");
        let rest = parts.next().unwrap();
        assert!(rest.starts_with("line one"), "the system prompt did not arrive: {result}");
        let dir = rest.rsplit(' ').next().unwrap();
        assert!(!Path::new(dir).exists(), "{dir} was left behind");
    }

    #[cfg(unix)]
    #[test]
    fn a_cancelled_ask_says_so() {
        // Standing in for a claude that never answers.
        let script = fake_claude("hang", "exec sleep 30");
        let runs = Arc::new(Runs::default());
        let cfg = Config { program: script.to_string_lossy().to_string(), config_dir: String::new(), model: String::new() };
        let on: Channel<Event> = Channel::new(|_| Ok(()));
        let r2 = runs.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            r2.cancel(7);
        });
        let started = Instant::now();
        let result = ask(&cfg, &runs, 7, "", "hello", &on);
        let _ = std::fs::remove_file(&script);
        assert_eq!(result, Err("cancelled".to_string()));
        assert!(started.elapsed() < Duration::from_secs(10), "the cancel did not stop it");
    }

    #[cfg(unix)]
    #[test]
    fn an_account_folder_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("mk-claude-private-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        create_private_dir(&dir).unwrap();
        let mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(mode, 0o700);
    }
}
