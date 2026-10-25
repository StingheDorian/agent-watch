# Agent Watch roadmap

Goal: a tool you trust every day — it tells you what you'd otherwise miss,
at the right moment, without noise.

## 1. Warn before it hurts
- [x] **Collision alarm** — two agents that aren't working together edit the same file: red bolt + halos, a banner naming the file, one notification. Teammates (same hub task or the Room) never trigger it.
- [x] **Limit meter** — 5h and weekly windows for GPT (from its logs) and Claude (opt-in status line, or a hit limit from its logs), reset times, a notification at 80% and 100%.
- [x] **Reliable "Needs you"** — one notification per request (sure signals at once, guesses after 30 s), click opens the session; tasks silent over an hour read "Stopped" instead of "Stalled".

## 2. Calm by default
- [ ] Show today's and active sessions; older ones live under "History".
- [ ] Group sessions by project on the stage and board.

## 3. One concept: Missions
- [ ] Merge Board tasks, Workspaces and Room into a Mission: goal + folder + chosen AIs, each working, discussing or reviewing.

## 4. Show what got done
- [ ] End-of-day recap: agents, files changed, tokens, one line per task with its diff.
- [ ] Review after a task: see the changes, Keep or Undo (git).

## 5. A real app
- [ ] Installer, start with Windows, first-run setup that finds your AIs.
