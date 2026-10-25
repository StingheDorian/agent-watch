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
- **Ollama:** runs your installed local model through the Ollama service at `127.0.0.1:11434`. It is chat-only and cannot read or edit project files. Ollama is also available in the cowork Room and as a chat task-board participant.

Both use your existing plans through the official CLIs: `claude` for Claude, and the `codex` tool bundled with the ChatGPT/Codex app for GPT. The conversation appears in the colony like any other agent, and replies stream into its **Transmit** box.

**Continue a conversation:** the **Transmit** box under any Claude or Codex session sends a follow-up (`claude -p --resume` / `codex exec resume`). Notes:
- A session that is busy in another window is never written to. Wait until it finishes.
- A Claude session that is open but idle elsewhere (e.g. in VS Code) gets your message as a **separate copy**, which appears in the colony as its own creature.
- Chats started as "just chat" stay locked down on every follow-up.
- Normal chats inside the ChatGPT or Claude **app windows** can't be reached; they live on those companies' servers.

The pin button in the title bar keeps the window on top of other windows, like an overlay.

## Run

Double-click `Agent Watch.lnk`, or:

```
npm start
```

`npm run check` runs the log parsers headless and prints every session found, which is handy after an agent updates its log format.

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
