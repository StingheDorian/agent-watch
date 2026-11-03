# Agent Watch

A desktop app that shows, live, what your AI coding agents are doing.

| Source | What it reads |
| --- | --- |
| **Claude Code** (CLI and VS Code) | `~/.claude/projects/*/*.jsonl` |
| **Codex** (CLI and desktop) | `~/.codex/sessions/**/rollout-*.jsonl[.zst]` |
| **GitHub Copilot Chat** (VS Code) | `%APPDATA%/Code/User/workspaceStorage/*/chatSessions/*.jsonl` |
| **Ollama** (local models) | Local Ollama API and `%LOCALAPPDATA%/Ollama/server.log` |
| **Any other tool** (Cursor, Windsurf, Aider…) | File changes in folders you add under Settings → Watched folders |

It reads these files to show what's happening. The only thing it ever sends is a message you type in the **Transmit** box.

## Talking to agents

**Start a conversation:** **+ New → Conversation**. Pick **Claude**, **GPT**, or **Ollama**, then:
- **just chat:** a plain conversation with no access to your files, commands or the web. Claude runs with no tools and no MCP servers. GPT runs in a read-only sandbox with every Codex tool family switched off. Both were checked: asked to read a file, they answer that they can't.
- **work in a folder:** a real agent in the folder you pick. Claude uses auto permission mode; GPT can edit files inside that folder only.
- **Ollama:** runs your installed local model through the Ollama service at `127.0.0.1:11434`. It has no file access unless you explicitly add work folders in the Room settings; then its bounded file tools work only inside those folders. Ollama is also available as a chat task-board participant.

**Rooms:** each Room is one mission with its own conversation, team, folders and shared direction; each open Room is a tab at the top (double-click a tab for its setup), **＋** starts a new one, and **Setup** changes the current one. In Setup you choose:
- **Team:** which AIs take part, a role for each (Lead, Researcher, Builder, Reviewer or Member), and whether it **may edit** the work folders or is **read-only** (Claude in plan mode, GPT in a read-only sandbox, Ollama without its write tool).
- **Workflow:** *Free* (you pick who answers; autopilot can relay), *Discuss* (the whole team talks; nobody changes files) or *Build* (one pass per message: Lead, Researcher, Builder, Reviewer in turn, each seeing the replies before theirs).

Changing the team, roles, access or workflow restarts the Room’s agents with the new setup on your next message; a fresh agent starts from the last 30 messages. Older single-Room data is migrated automatically (the old file is kept as `cowork.v1-backup.json`), and old Missions become Rooms.

**Stopping and closing:** **Stop** (next to Send, shown while anything is running) halts every AI that is writing plus any queued relay or Build turns; the conversation and each AI’s session stay, so your next message carries on. The **stop** link on a “writing…” line stops just that AI. A tab’s **✕** (or a middle-click, or **Setup → Close room**) closes a Room: its AIs stop and it moves to the **Closed** menu at the end of the tabs, where choosing it reopens it with its conversation intact. **Delete room** removes it and its conversation for good.

Inside a Room: Room agents appear together inside a labeled membrane in the Colony. The conversation autosaves locally and **Save** immediately flushes the Room and transcript to disk. Add up to eight work folders in **Setup** to grant the team access only to those folders; changing the grant restarts their Room sessions with the updated scope. Claude and GPT work sessions can use their CLI terminal tools in granted folders. Ollama can request to run conventional npm test/check/lint/typecheck/build scripts when **Allow Ollama to run project scripts** is enabled, but every run pauses for an **Approve once** or **Deny** decision in the Room. Scripts execute project code, so approve only commands and folders you trust. **Allow agents to use the isolated browser** gives selected Room agents a separate, temporary browser for public HTTPS search, reading and interaction. Email, codes, credentials and detected personal information require your approval before typing, and every download requires approval and a save location. It has no saved sign-ins and blocks private/local addresses. Choose **∞** beside the discussion turn limit to let agents continue until you press **stop**.

Both use your existing plans through the official CLIs: `claude` for Claude, and the `codex` tool bundled with the ChatGPT/Codex app for GPT. The conversation appears in the colony like any other agent, and replies stream into its **Transmit** box.

**Continue a conversation:** the **Transmit** box under any Claude or Codex session sends a follow-up (`claude -p --resume` / `codex exec resume`). Notes:
- A session that is busy in another window is never written to. Wait until it finishes.
- A Claude session that is open but idle elsewhere (e.g. in VS Code) receives your message in the **same conversation**. If it is still working, the hub refuses the send rather than creating a fork or writing concurrently.
- Chats started as "just chat" stay locked down on every follow-up.
- Normal chats inside the ChatGPT or Claude **app windows** can't be reached; they live on those companies' servers.

The pin button in the title bar keeps the window on top of other windows, like an overlay.

## Terminal

The **>_** button in the title bar (or <kbd>Ctrl</kbd>+<kbd>`</kbd>) opens a panel at the bottom, in the hub and in the Room window:
- **AI commands:** every shell command the hub’s AIs run (Claude’s Bash, GPT’s commands, the npm scripts you approve for Ollama), with its output and exit code, live. In the Room window it shows this Room’s AIs by default; switch to *All AIs* for everything. A dot on **>_** means new commands arrived while the feed was out of view.
- **＋** opens a real PowerShell (PowerShell 7 when installed) in the Room’s first work folder, or in the hub in your most recent project. Open several; each is a tab. <kbd>Ctrl</kbd>+<kbd>C</kbd> copies when text is selected, <kbd>Ctrl</kbd>+<kbd>V</kbd> pastes. Drag the panel’s top edge to resize. A window’s shells close with it.

The feed only covers conversations the hub runs (Rooms, board tasks, hub chats); sessions you run in your own terminal or VS Code show up in the colony as before.

## Install on Windows

Download and run `Agent-Watch-Setup-<version>.exe` from the project’s GitHub Releases. The per-user installer creates Start Menu and desktop shortcuts, launches the app after setup, and keeps settings and Room data in your Windows user profile. On first launch a short setup shows which AIs it found on this PC, suggests project folders to watch for other tools, and asks how much history to show; run it again from **Settings**. Uninstall from **Settings → Apps → Installed apps**; your data is kept unless you remove it yourself. In **Settings → General**, choose whether the app starts when you sign in and whether closing its window keeps it running in the notification area.

To build the installer from a checkout, install Node.js 20 or later, then run:

```
npm ci
npm start
npm run dist:win
```

The installer is written to `release/`. `npm run pack:win` creates an unpacked Windows build for local testing. Builds are unsigned unless you configure a Windows code-signing certificate; Windows may show a SmartScreen warning for unsigned installers. The application requires Windows 10 or later. Agent integrations are discovered from software already installed on the PC; install Claude Code, the ChatGPT/Codex app, VS Code, or Ollama separately if you want to use those integrations. Agent Watch itself does not include or bundle those services.

`npm run check` runs the log parsers headless and prints every session found, which is handy after an agent updates its log format.

## Install on Linux

Two packages are built for x64 Linux (tested on Ubuntu with GNOME):
- **`.deb`** (Ubuntu, Debian, Mint): `sudo apt install ./Agent-Watch-<version>-amd64.deb`. Adds Agent Watch to the app menu. Remove it with `sudo apt remove agent-watch`.
- **AppImage** (any distribution): `chmod +x Agent-Watch-<version>-x86_64.AppImage`, then run it. Needs `libfuse2` (`sudo apt install libfuse2t64` on Ubuntu 24.04 and later).

To build them from a checkout, install Node.js 20 or later, then run `npm ci` and `npm run dist:linux`. Both files are written to `release/`; `npm run pack:linux` creates an unpacked build for local testing.

What differs from Windows:
- Paths follow Linux conventions: Copilot Chat sessions and VS Code settings come from `~/.config/Code`, Ollama's log from `~/.ollama/logs/server.log` (written by `ollama serve`; the systemd service logs to the journal instead, so only the local API is read then). Claude Code and Codex are found in `~/.local/bin` or on `PATH`.
- PC resources read `/proc`. Graphics memory is shown for NVIDIA (`nvidia-smi`) and AMD cards; integrated Intel graphics report none, as on Windows.
- **Desktop apps** are found through their app-menu launchers (`.desktop` files). Opening them minimised isn't supported, because Wayland doesn't let one app minimise another's window.
- **Start when I sign in** writes `~/.config/autostart/agent-watch.desktop`.
- The tray icon needs a desktop with tray support. Ubuntu has it built in; on plain GNOME install the *AppIndicator* extension, or turn off **close to tray** so closing the window quits the app.

## Colony

The home screen. Every session is an ink creature: busy ones are large and gather in the middle, idle ones are small seeds drifting around the edge, and sessions in the same project are joined by thin ink threads. Every step an agent takes flies in as a droplet and feeds its creature. Creatures reach toward your mouse. Click one to open its focus view; **colony** in the title bar or <kbd>Esc</kbd> brings you back.

## Summon

**+ summon** starts things:
- **Background Claude agent:** runs `claude --bg` in a folder with a first task, then shows up in the colony like any other session.
- **VS Code + Claude:** opens a new VS Code window whose terminal starts Claude by itself. This relies on VS Code's automatic tasks (`task.allowAutomaticTasks`), and VS Code only runs those in folders it trusts, so the first time per folder you may need to accept the trust prompt in the new window.
- **Desktop apps:** ChatGPT and Claude, optionally minimised.

## What you see in focus

- **Status per session**: *Working*, *Needs you?* (the agent asked a question, or an action is stuck long enough to suggest a permission prompt; long commands get a longer grace period, especially in auto-approve sessions), *Finished*, *Stalled* or *Idle*.
- **Current task only**: your request as the heading, then just this task's steps (the running one highlighted, older ones folded away).
- **Time estimate**: a ring around the orb fills toward the expected finish; the faint band is where it will most likely end. If the agent wrote a plan (Claude's TodoWrite, Codex's update_plan) the estimate follows plan progress; otherwise it uses history — of past tasks that ran at least this long, when did they finish?
- **Full history** (link under the steps): the whole timeline, every file touched (*Open* jumps to it in VS Code) and tool usage.
- **Tray icon** coloured by overall status (amber = needs you, blue = working, green = finished), plus Windows notifications when an agent finishes or needs you.

Closing the window keeps it running in the tray. Quit from the tray menu.

## Layout

```
src/main.js            Electron window, tray, notifications, settings
src/core/monitor.js    discovers sessions, follows logs, detects status changes
src/core/session.js    normalized session model + status rules
src/core/tail.js       incremental reader (only the last 6 MB of huge logs)
src/adapters/*.js      one parser per agent; add a file here for a new agent
src/renderer/          the UI (plain HTML/CSS/JS)
```

Adding an agent means writing an adapter with `discover()`, `createState()` and `handle(session, record, state)`, then listing it in `ADAPTERS` in `monitor.js`.
