# Agent Watch roadmap

Goal: a tool you trust every day — it tells you what you'd otherwise miss,
at the right moment, without noise.

## 1. Warn before it hurts
- [x] **Collision alarm** — two agents that aren't working together edit the same file: red bolt + halos, a banner naming the file, one notification. Teammates (same hub task or the Room) never trigger it.
- [x] **Limit meter** — 5h and weekly windows for GPT (from its logs) and Claude (opt-in status line, or a hit limit from its logs), reset times, a notification at 80% and 100%.
- [x] **Reliable "Needs you"** — one notification per request (sure signals at once, guesses after 30 s), click opens the session; tasks silent over an hour read "Stopped" instead of "Stalled".

## 2. Calm by default
- [x] Show today's and active sessions; older ones live under "History".
- [x] Group sessions by project on the stage and board.

## 3. One concept: Missions
- [x] Start the merge: a named mission owns a goal, folder and selected AIs; mission tasks stay linked to it, and the team can discuss that goal in Room.
- [x] Several Rooms, each a mission: its own team (a role and edit or read-only access per AI), workflow (Free, Discuss, Build) and folders; old Missions became Rooms.
- [ ] Board tasks live inside their Room.

## 4. Show what got done
- [x] End-of-day recap: agents, files changed, tokens, one line per task with its diff; grouped by project, with Copy for a stand-up note.
- [x] Review after a task: see task-scoped changes, Keep or guarded Undo (Git; only from a clean baseline, only unchanged task files, protecting other edits).

## 5. A real app
- [x] Per-user Windows installer, shortcuts, start with Windows, and local integration discovery.
- [x] First-run setup that walks through detected AIs and watched folders.
