# mk

A standalone Markdown viewer and editor with [Harper](https://github.com/automattic/harper) built in.

Harper runs inside the app as a library (`harper-core`), not as a language server beside it, so there is nothing else to install. It checks your prose as you type: spelling, grammar and style. Code blocks, inline code and front matter are skipped, and your text never leaves your machine unless you turn on [Ask Claude](#ask-claude) and use it.

```sh
./run.sh samples/tour.md        # build once (a few minutes), then open
./install.sh                    # put `mk` on your PATH and in "Open With"
mk notes.md                     # edit
mk a.md b.md c.md               # open several files, one tab each
mk -v README.md                 # open in preview-only mode
```

The scripts above are for Linux. For macOS and Windows, see [Installing](#installing).

## Installing

Installers for each platform are attached to each [GitHub Release](https://github.com/dsasante1/mk/releases):

| Platform | Download | Notes |
| --- | --- | --- |
| Linux | `.deb`, `.rpm` or `.AppImage` | Or build from source and run `./install.sh`, below. |
| macOS (Apple silicon and Intel) | `.dmg` | Open it and drag mk to Applications. |
| Windows 10 and 11 | `-setup.exe` or `.msi` | Run it and follow the steps. |

The installers are not code-signed yet, so the first launch shows a warning:

- **macOS** says mk "cannot be opened because the developer cannot be verified". Right-click mk in Applications, choose **Open**, then choose **Open** again. You only need to do this once.
- **Windows** SmartScreen says "Windows protected your PC". Click **More info**, then **Run anyway**.

On a Mac, the keys below use Cmd where they say Ctrl.

## What it does

**Editing.** A CodeMirror 6 editor set up for prose. Headings, emphasis, links and code are styled in place, fenced code is highlighted in its own language, and lists continue when you press Enter. It also has find and replace, multiple cursors and full undo history.

**Viewing.** A live preview with GitHub-flavoured rendering: tables, task lists, strikethrough, autolinks, heading anchors, highlighted code, raw HTML (sanitised) and front matter. Images next to the document load from disk. The preview scrolls in step with the editor. You can tick a task in the preview and the editor changes with it. A link to another Markdown or `.txt` file opens that file in mk.

**Plain-text files.** A `.txt`, `.text` or `.log` file opens as plain text, not Markdown. The editor shows it as typed: no heading or emphasis styling, and Ctrl+B, Ctrl+I, Ctrl+K and Ctrl+H insert nothing. The preview keeps its line breaks and spacing and shows `#`, `*` and `<tags>` as the characters they are. Harper checks all of it, including text in backticks or indented four spaces, which in Markdown would be code. The section rail is hidden, since a text file has no headings. Ask Claude is told the file is plain text and asked not to add Markdown, and **Edit document** works on a copy named `document.txt`. A document's kind comes from its name: Save As `notes.txt` makes an Untitled or Markdown tab plain text, and the other way round. Read aloud, a `.txt` file is read by sentence, as Markdown is, and a `.log` file a line at a time, so each record is read on its own whether or not it ends in a full stop. In the Save dialog, type the extension: the dialog does not tell mk which file type you picked, so a name with no extension is saved as `.md` (or `.txt` if the tab already was one).

**Split panes.** The editor and the preview can each be split into more panes showing the same document, so you can read or write one part while looking at another. Hover over a pane and use its buttons to split it right or down, or press Ctrl+\\ (right) or Ctrl+Shift+\\ (down) to split the pane you last clicked. Split a pane again, either way, to build a grid of up to six panes on each side. Drag the line between two panes to resize them; double-click it to make them even. Every pane scrolls on its own. Text typed in any editor pane appears in all of them at once, and Ctrl+Z undoes it from any pane. Harper's underlines, find, and scroll sync stay with the first editor and preview pane. The layout is kept across restarts. Close an extra pane with its × button.

**Several files at once.** Each open file gets a tab. Open several from the Open dialog, the command line or by dropping them on the window. A file that is already open is not opened twice. Each tab keeps its own undo history, cursor and scroll position. Click a tab or press Ctrl+Tab to switch between them. Click a tab's × (or middle-click the tab, or press Ctrl+W) to close it. A tab with unsaved changes shows a dot in place of the × and asks before it closes. Closing the window asks about every unsaved tab in turn.

**Recent files.** The clock button in the top bar (or Ctrl+Shift+O) drops down the files you opened most recently, newest first, each with its folder. Click one — or use the arrow keys and Enter — to open it; Esc closes the menu. The list is kept across restarts and shared between windows, and "Clear recent files" empties it.

**Finding your place.** A short dash for each heading sits at the right edge of the page. The dash for the section you are reading is longer and coloured, and it moves as you scroll. Click a dash to go to its section, or hover over the dashes to see the headings by name. It works in the editor-only view too, and you can turn it off in Settings.

**Finding text.** Ctrl+F, or the magnifying-glass button in the top bar, opens a find bar that works in every view. Every match is highlighted as you type, and the bar counts them ("3 of 12"). Enter and Shift+Enter (or F3 and Shift+F3) move to the next and previous match, wrapping at the ends. When the editor is showing, each match is selected in the source, and in split view the preview follows. In preview-only view the bar searches the rendered text, so "foo bar" finds `foo **bar**`, and moving to a match scrolls the preview to it. Aa turns on match case. Esc closes the bar and leaves the last match selected. Ctrl+Shift+F opens find and replace in the editor, starting from whatever you searched for.

**Harper.** Underlines come in three colours:

| | Group | Harper kinds |
| --- | --- | --- |
| red | Spelling | Spelling, Typo |
| amber | Grammar | Grammar, Agreement, Punctuation, Capitalization, Repetition, Usage, … |
| blue, dotted | Style | Style, Readability, Redundancy, Word choice, … |

Each issue offers Harper's fixes plus three more actions:

- **Add to dictionary** (spelling only). The word goes into your personal dictionary and is accepted in every document.
- **Ignore here.** Hides this one issue in this file. It stays hidden across edits and restarts, because mk stores Harper's context hash (the lint plus the words around it), not a position.
- **Turn off rule.** Disables the rule everywhere. You can turn it back on in Settings.

You can reach these actions by hovering an underline, pressing Ctrl+. on it, or using the issues panel (Ctrl+Shift+M). The panel lists every issue with its context and can be filtered by group.

**Staying current.** mk polls the open file every two seconds. If it changes on disk and you have no unsaved edits, mk reloads it silently, so you can leave it open as a viewer beside another editor. If you do have unsaved edits, mk asks before reloading. Line endings (LF or CRLF) are kept as they were. Saves are atomic, and they keep symlinks and file permissions intact.

**Auto save.** Turn on "Save automatically" in Settings and mk saves each file about a second after you stop typing. It also saves when you switch tabs or leave the window, and it saves files as you close them instead of asking. Auto save is off by default. Untitled documents still need Ctrl+S the first time, because mk will not choose a name for you. If another program changes a file while you have unsaved edits, auto save stops for that file and the usual reload question decides. If a save fails, mk tells you once and tries again after your next edit.

**Read aloud.** The speaker button in the top bar (or Ctrl+Shift+Space) reads the document to you, starting from the first sentence on screen. In the editor-only view it starts at the cursor. The sentence being read is highlighted in the preview, and its lines are marked in the editor; the preview scrolls to keep it in view. A bar at the bottom of the window has play and pause, previous and next sentence, stop, the speed, and a switch between reading to the end and stopping at the end of the current section. Alt+click a sentence in the preview to read from there. Alt+[ and Alt+] step back and on while reading, and Esc stops. You can keep typing while it reads: the highlight follows your edits. mk remembers where you stopped in each file and carries on from there the next time you press play. Code blocks are skipped unless you turn that off in Settings.

The voice comes from a speech engine on your machine; nothing is sent anywhere. mk knows two, and you can add more.

- [piper](https://github.com/rhasspy/piper) is fast and natural. mk finds piper and its voices on `PATH`, in the [Pied](https://pied.mikeasoft.com) app's folder, in `~/.local/share/piper`, `~/.local/share/piper-voices` and `/usr/share/piper-voices`, and in `voices/` in mk's settings folder. You can also give the program's path in Settings. Medium-quality voices start speaking sooner than high-quality ones, so "Automatic" prefers them.
- [Kokoro](https://github.com/thewh1teagle/kokoro-onnx) sounds more natural still, with 50-odd voices in nine languages. It runs as one helper process that keeps the model loaded, so after the first sentence each one takes well under a second on a laptop CPU. mk looks for it in `kokoro/` in its settings folder; to set it up there (Python 3.10–3.13):

  ```sh
  cd ~/.config/mk && mkdir -p kokoro && cd kokoro
  uv venv --python 3.13 .venv && uv pip install --python .venv/bin/python kokoro-onnx
  curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
  curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
  ```

  Or give the Python that has kokoro-onnx, and the model (with `voices-v1.0.bin` beside it), in Settings. `kokoro-v1.0.int8.onnx` is a smaller, faster model.

Choose the voice in Settings, under Read aloud, where "Hear the voice" plays a sample and each engine shows how many voices it has or why it cannot be used. Without any engine, mk uses your system's voices through the webview. On macOS and Windows these sound good; on Linux WebKitGTK only has Flite's, which sound robotic.

**More engines.** Any program that can write a WAV can be added under `speechEngines` in `settings.json`. A `command` engine is run once per sentence, like piper: the sentence goes in on stdin, and `{voice}`, `{text}` and `{output}` in its arguments are filled in. The WAV is the `{output}` file, or stdout if there is none. A `server` engine is started once and kept running; it reads one JSON request per line on stdin and answers each with one line on stdout, as described at the top of `src-tauri/src/engines.rs` (`kokoro_server.py` is a worked example). For example:

```json
"speechEngines": [
  { "id": "espeak", "name": "eSpeak NG", "kind": "command",
    "command": ["espeak-ng", "-v", "{voice}", "-w", "{output}", "--stdin"],
    "voices": ["en-gb", "en-us"] },
  { "id": "mytts", "name": "My TTS", "kind": "server",
    "command": ["~/tts/.venv/bin/python", "~/tts/server.py"] }
]
```

Only the voices an engine lists reach its command line. A `server` with no `voices` is asked for its own. Prefer taking the sentence on stdin to `{text}`: the sentence comes from your document, so one that starts with `-` (say, "-5 degrees", or text in a file someone sent you) would reach the program as an option. If the program can only take the text as an argument, put `"--"` before `"{text}"`, if the program accepts it, so nothing after it is read as an option. Nothing goes through a shell, so a sentence cannot run commands. If an entry has a mistake, Settings lists it with what is wrong, and the other engines still work; the entry is kept as you wrote it.

**Speech rules.** Text written to be read is not always text that sounds right. mk already drops URLs and reads "e.g.", arrows and currency properly. For anything particular to your documents, put a `.mk-speech.json` beside them, or in any folder above them; mk uses the nearest one. For example:

```json
{
  "skip": { "sections": ["Links"], "startingWith": ["Sources:"], "code": true },
  "abbreviations": ["v", "No", "Ltd"],
  "words": { "SSNIT": "snit", "Ltd": "Limited" },
  "spell": { "acronyms": true, "except": ["ECOWAS"] },
  "replace": [
    { "find": "\\bAct (\\d{3,4})\\b", "with": "Act ${digits:1}", "note": "Act 992 → Act 9 9 2" },
    { "find": "^0(\\d)\\. ", "with": "Topic $1. ", "in": "headings" }
  ]
}
```

| Key | What it does |
| --- | --- |
| `skip.sections` | Headings whose sections are not read, up to the next heading of the same or a higher level |
| `skip.startingWith` | A paragraph or list item that starts with one of these is not read |
| `skip.code` | Overrides the Settings choice about code blocks |
| `abbreviations` | Words whose full stop does not end a sentence. Common ones (Mr, Dr, e.g., No, …) are built in |
| `words` | Whole words to say differently: names the voice gets wrong, abbreviations to expand |
| `spell.acronyms` | Spell out words in capitals ("SEC" as "S E C"), except those in `except` and Roman numerals. Lines set entirely in capitals are left alone |
| `replace` | Regular expressions, applied in order to each sentence. `with` takes `$1`, `$&` and `${name:N}`, which transforms group N: `digits` ("992" as "9 9 2"), `letters` ("L.I." as "L I"), `upper`, `lower`, `roman` ("iv" as 4) and `sub` (a subsection: "a" as "A", "ii" as 2). `repeat` applies a rule until nothing changes, `in` limits it to `headings` or `text`, and `note` is for you |

The file holds regular expressions and word lists, never code, so a folder someone else wrote can change how its text is read but nothing more. A rule with a mistake in it is reported when reading starts, and the others still apply.

## Ask Claude

Press Ctrl+J (or the sparkle button in the top bar) to open the Claude panel, docked at the right of the window. It is a conversation: each message is sent with the ones before it, so a follow-up like "do it", "shorter" or "the same for the next paragraph" carries on from Claude's last answer. **New** starts a fresh conversation, and **Chats** goes back to an earlier one, or deletes it. Conversations are saved and come back when mk starts, so you can pick one up the next day: the thread as it was, and what Claude is told of it. A suggestion still waiting for review when mk closed comes back as "not reviewed", not as an edit to accept. **Keep conversations after mk closes** in Settings → Claude (on by default) controls this; off, they last until mk closes.

What you ask about is shown as a chip above the box. Select text in the editor or the preview while the panel is open and the chip follows it; Ctrl+J takes the current selection (or the word at the cursor). Click ✕ on the chip to ask about the whole document instead.

- **Ask** (Enter) answers in the thread and changes nothing on its own. When text is selected in the editor and you ask for a change ("make this clearer", or "do it" after Claude offers one), Claude can answer with a suggested edit.
- **Edit** (Ctrl+Enter) rewrites the selection as you describe. Type `/` for the quick actions: `/explain`, `/define`, `/clearer`, `/shorter`, `/formal` and `/fix`.
- **Document** (Ctrl+Shift+Enter) changes the whole document as you describe, for edits that are not about one selection: "fix every typo", "turn the bullet list under Setup into a table", "rename Foo to Bar throughout". Claude Code makes the edits on a copy of the document, never on the file itself. A document can be up to 400,000 characters.
- Suggested edits are shown **in the document**: the old text struck through and the new text after it, in the editor and as a box in the preview, with **Accept** and **Reject** beside each one. The thread has the same buttons, **Accept all** and **Reject all** for several changes, and links to each change. Accepting puts it in as one edit, so Ctrl+Z takes it back, and Harper checks it like anything you type. Nothing is saved until you save. Anything you type while Claude works is kept; a suggestion whose text you edit before accepting it is dropped, and the thread says so. Claude hears what you accepted or rejected, so the next message can build on it.
- Text selected in the preview can be asked about, explained and defined, but not rewritten: what the preview shows cannot always be traced back to one exact place in the Markdown. Select it in the editor (Ctrl+1 or Ctrl+2) to rewrite it.
- A selection can be up to 24,000 characters.

mk does this through Claude Code, the `claude` program, signed in as your own account; mk holds no key and never reads Claude Code's credentials. Claude Code's settings files are not read either, so an API key or provider set only in its `settings.json` is not used: sign in, or set it in the environment mk starts in. It runs `claude -p` with every tool turned off, no MCP servers, no settings files (so no hooks) and nothing saved as a session, in an empty folder of its own. **Edit document** is the one exception to "no tools": the folder holds a copy of the document as `document.md` (`document.txt` for a plain-text file), and Claude Code gets only its `Read` and `Edit` tools, in `--restricted` mode, which confines them to that folder and leaves out everything that runs commands or code. Edits to the copy are allowed without asking; anything else that would need permission is refused. When it is done, mk reads the copy back, compares it with what it sent and deletes the folder. Answers count against your Claude plan's usage like any other Claude Code use.

The panel shows which account answers. If Claude Code is not signed in, **Sign in…** runs `claude auth login`: a browser opens, you approve, and you paste the code it shows into the panel. In Settings → Claude you can choose the model (the latest Fable, Opus, Sonnet or Haiku, a particular version, or any other model name Claude Code accepts; which ones you can use depends on your plan), give the path to `claude` if mk cannot find it (it looks on `PATH`, then in `~/.local/bin`, `~/.claude/local` and `~/.npm-global/bin`), and set an account folder. The account folder is Claude Code's `CLAUDE_CONFIG_DIR`: point it at another folder to use a second account, and sign in to that one from the panel.

**History.** The panel's **History** button lists what you asked since mk started, newest first: the selected text, your question or instruction, the answer, and for a rewrite or document edit whether you accepted, discarded or partly applied it. Click an entry to open it, **Copy** its answer, or **Ask again** to put the question back in the box; the search box filters them. By default this is kept only until mk closes. Turn on **Keep a history of questions and answers** in Settings → Claude to save it in `assist-history.json` (the last 100 requests, readable by you alone); the text sent around the selection for context is not saved. **Clear** in the History view (click twice) forgets all of it.

**Claude Code sessions.** Separately, **Let Claude Code keep each request as a session** (Settings → Claude, off by default) drops `--no-session-persistence` and runs every request in one folder, `claude-sessions` in mk's settings folder, named after what was asked (`mk: Explain · notes.md`). Run `claude --resume` in that folder (with the same account folder, if you set one) to list them, read them or carry one on as a conversation. Claude Code then stores each request whole, document text sent with it included, among its own sessions in `~/.claude` (or the account folder), until you delete them there.

Ask Claude is off until you turn it on. The first Ctrl+J asks first.

## Privacy and untrusted files

Grammar checking runs entirely on your machine. The one thing that goes over the network is a remote image: when a document contains `![](https://…)`, the preview fetches it, as a browser or GitHub would. That means opening a Markdown file someone else wrote can tell the server hosting its images that the file was opened, and from what IP address. Read untrusted documents in the editor-only view (Ctrl+1) if that matters to you.

**Ask Claude** sends text to Anthropic (or to the provider your environment sets Claude Code to use, such as Bedrock, which the panel then names), and only when you use it: your message, the conversation so far (up to about 32,000 characters, oldest turns dropped first), the selection, and the document around it (all of it, up to about 24,000 characters; past that, the part around the selection), along with the file's name and the heading the selection is under. **Edit document** sends all of the document, as the editor has it. Nothing is sent when you open a file, as you type, or when Ask Claude is off. What happens to that text on Anthropic's side is set by your Claude account's terms, as for any Claude Code use. A document someone else wrote can contain text aimed at the model. Claude Code runs with no tools (for Edit document, only file tools that cannot reach outside a temporary folder holding a copy of the document), and answers are shown as text only (no images or other content that loads from the web), so such text can at most steer the answer, and a rewrite or document edit still waits for you to accept it. Conversations are kept on disk by default (`assist-chats.json`, readable by you alone), so they outlast a restart; turn off **Keep conversations after mk closes** in Settings → Claude to keep nothing. Otherwise nothing of a request is kept on disk afterwards, by mk or by Claude Code; the two history settings under Ask Claude change that, and say what they keep.

Everything else about an untrusted document is contained. Raw HTML in the preview is sanitised and scripts cannot run. The preview can load local images only from the document's own folder. Links open in your browser only if they are `http`, `https` or `mailto`, and a relative link opens only if it points to a Markdown or plain-text file.

## Keys

| Key | |
| --- | --- |
| Ctrl+N / Ctrl+O / Ctrl+S / Ctrl+Shift+S | New tab, open, save, save as |
| Ctrl+Shift+O | Recent files menu (arrows and Enter to open, Esc closes) |
| Ctrl+Tab / Ctrl+Shift+Tab (or Ctrl+PageDown / PageUp) | Next / previous tab |
| Ctrl+W | Close tab |
| Ctrl+1 / Ctrl+2 / Ctrl+3 | Editor only, split, preview only |
| Ctrl+Shift+V | Toggle preview only |
| Ctrl+\\ / Ctrl+Shift+\\ | Split the pane you last used right / down |
| Ctrl+Shift+M | Harper issues panel |
| Ctrl+. | Quick fix at the cursor (1–9 picks, Enter applies, Esc closes) |
| F8 / Shift+F8 | Next / previous issue |
| Ctrl+B / Ctrl+I / Ctrl+` / Ctrl+Shift+X | Bold, italic, code, strikethrough (toggle) |
| Ctrl+K | Link. The URL placeholder is selected, ready to type over |
| Ctrl+J | Open the Claude panel on the selection (Enter asks, Ctrl+Enter rewrites, Ctrl+Shift+Enter edits the whole document, `/` quick actions, Esc closes) |
| Ctrl+H | Cycle heading level |
| Ctrl+F | Find in any view (Enter / Shift+Enter, or F3 / Shift+F3, to step through matches; Esc closes) |
| Ctrl+Shift+F | Find and replace in the editor |
| Ctrl+= / Ctrl+- / Ctrl+0 | Font size |
| F7 | Toggle light and dark |
| Ctrl+Shift+Space | Read aloud from where you are; pause; resume |
| Alt+[ / Alt+] | Previous / next sentence while reading |
| Alt+click in the preview | Read aloud from that sentence |
| Esc | Stop reading (once nothing else is open) |
| Ctrl+, | Settings |
| Ctrl+Q | Quit (asks if there are unsaved changes) |

You can also drop files on the window to open them.

## Settings

Settings live in `~/.config/mk/` (or `$XDG_CONFIG_HOME/mk/`) on Linux and macOS, and in `%APPDATA%\mk\` on Windows:

- `settings.json` holds the theme, view, font, wrapping, auto save, Ask Claude (`assist`, `claudeModel`, `claudeProgram`, `claudeConfigDir`, `claudeHistory`, `claudeKeepSessions`), dialect (American, British, Canadian, Australian, Indian) and per-rule overrides. Rules you have not touched follow Harper's defaults, so rules added in a newer Harper arrive switched on. A malformed file never stops mk from starting. A field with the wrong type falls back to its default on its own, and keys mk does not recognise are kept when it saves.
- `dictionary.txt` is your personal dictionary, one word per line. You can edit it by hand.
- `ignored.json` holds the issues you ignored, by file.
- `assist-chats.json` holds the Claude panel's conversations while **Keep conversations** is on: the last 50, each with your messages, what they were about (a short excerpt of the selection), Claude's answers and what became of its suggestions. Readable by you alone. **Clear saved conversations** in Settings, or **Delete all** in the panel's Chats list, removes it.
- `assist-history.json` holds the Claude panel's saved history, only while **Keep a history** is on: for each of the last 100 requests, the time, the kind, the file's name, the selection, the question, the answer and what became of a suggestion.
- `claude-sessions/` is the folder kept Claude Code sessions run in; it stays empty (Claude Code keeps the sessions themselves under `~/.claude/projects/`).
- `speech-places.json` holds where you stopped reading aloud in each file, for the last 200 files.
- `voices/` is one place mk looks for piper voices (a `.onnx` model with its `.onnx.json` beside it).
- `kokoro/` is where mk looks for Kokoro: `.venv/` with kokoro-onnx, the model and `voices-v1.0.bin`.

## Building

You need Rust 1.85 or newer and Node 20 or newer, plus what Tauri 2 needs on your platform:

- **Linux:** the WebKitGTK development packages (`libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libsoup-3.0-dev`).
- **macOS:** the Xcode Command Line Tools (`xcode-select --install`).
- **Windows:** the Microsoft C++ Build Tools ("Desktop development with C++") and WebView2, which Windows 10 and 11 already include.

`npx tauri build` makes this platform's installers: `.deb`, `.rpm` and AppImage on Linux, `.app` and `.dmg` on macOS, and `.msi` and a setup `.exe` on Windows. `run.sh` and `install.sh` are Linux only.

To publish a release, push a version tag (`git tag v0.2.0 && git push origin v0.2.0`). The Release workflow builds the installers on all three platforms and attaches them to a draft GitHub Release. Check the draft, then publish it.

```sh
npm install
npx tauri build --no-bundle     # binary at src-tauri/target/release/mk
npx tauri build                 # also this platform's installers
npm run app                     # dev build with hot reload

npm test                        # frontend unit tests (vitest)
npx tsc --noEmit                # typecheck
cargo test --manifest-path src-tauri/Cargo.toml    # Harper bridge, settings, CLI
```

## How it is put together

| | |
| --- | --- |
| `src-tauri/src/grammar.rs` | Harper on its own thread. It keeps one `LintGroup` for the app's lifetime, so Harper's per-sentence cache works, and it answers only the newest request. It also converts Harper's `char` offsets to the UTF-16 offsets JavaScript uses. |
| `src-tauri/src/settings.rs` | Tolerant settings, the dictionary, ignored issues, and atomic writes. |
| `src-tauri/src/speech.rs` | Read aloud: finding piper and its voices, finding the rules file, and remembering places. |
| `src-tauri/src/engines.rs`, `src-tauri/src/kokoro_server.py` | Speech engines: piper, Kokoro and those in settings, run per sentence or kept running, each turning one sentence into a WAV. |
| `src-tauri/src/claude.rs` | Ask Claude: finding `claude`, running it with its tools off (or, for Edit document, only `Read` and `Edit` on a copy in a temporary folder) and streaming the answer back, the account's status, and signing in. Kept sessions run in `claude-sessions`. |
| `src-tauri/src/history.rs` | The Claude panel's saved history, `assist-history.json`: tolerant load, capped, private. |
| `src-tauri/src/chats.rs` | The Claude panel's saved conversations, `assist-chats.json`: tolerant load, capped, private. |
| `src-tauri/src/main.rs` | File I/O, the command line, and the Tauri commands. |
| `src/grammar.ts` | When to lint and how to show the results. Edits made while a lint is running are mapped onto its results, so underlines never land on the wrong words. |
| `src/editor.ts` | CodeMirror setup and the formatting commands. |
| `src/markdown.ts`, `src/preview.ts` | Rendering with source-line anchors, sanitising, images, links and scroll sync. |
| `src/panes.ts`, `src/mirrors.ts` | Split panes: the layout tree and how it is drawn and resized, and extra editor panes kept in step with the first one, which holds the one undo history. |
| `src/section-nav.ts` | The section rail: which heading you are under, and jumping between them. |
| `src/reader.ts` | Read aloud: the sentences of the rendered page and their highlights, where to start, the player bar. |
| `src/speech-text.ts`, `src/speech-rules.ts` | Splitting text into sentences, and the speech rules file with the built-in clean-up. |
| `src/speech-engine.ts` | The two kinds of voice: an engine's clips, played through an `<audio>` element one sentence ahead, and the webview's own speech; choosing "Automatic". |
| `src/assist-text.ts`, `src/assist.ts`, `src/assist-inline.ts` | Ask Claude: what is sent (the conversation so far included) and how a rewrite is tidied and placed; the docked conversation panel; and the suggested edits drawn in the editor, which CodeMirror maps through edits and the panel applies only on Accept. |
| `src/doc-diff.ts` | Line diff between the document sent for Edit document and Claude's edited copy, as hunks to review and apply. |
| `src/main.ts` | The app shell. |

## Credits and licence

mk is released under the [MIT licence](LICENSE).

Grammar checking is [Harper](https://github.com/automattic/harper) by Automattic, licensed under Apache-2.0. Read aloud uses [piper](https://github.com/rhasspy/piper) or [Kokoro](https://github.com/thewh1teagle/kokoro-onnx) when one is installed; neither is bundled with mk. mk also builds on [Tauri](https://tauri.app), [CodeMirror](https://codemirror.net), [markdown-it](https://github.com/markdown-it/markdown-it), [DOMPurify](https://github.com/cure53/DOMPurify) and [highlight.js](https://highlightjs.org), each under its own permissive licence.
