# Changelog

All notable changes to Visual Impression. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
follows [semantic versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.14] - 2026-12-17

### Fixed

- The arrangement VS Code stores is read again in a window that has a
  terminal the stored layout does not list (one in the editor area, or one an
  extension keeps in the background). 0.4.13 left out terminals created
  hidden, which was wrong twice: the terminals this extension restores are
  created that way too, so a restored window never matched, and the extra
  terminal seen after a reload was not one of them. The reading now remembers
  which shell each stored id is and matches only what is new since the last
  reading; a terminal left over when every id has its shell is set aside. A
  window whose very first reading already has such a terminal still needs
  **Remember the terminal layout** once.

### Added

- The **Visual Impression** output channel says, whenever it changes, whether
  the stored arrangement was read or why it was skipped.

## [0.4.13] - 2026-12-17

### Fixed

- The arrangement VS Code stores is read again in a window that also has a
  terminal outside the panel. A terminal an extension keeps hidden, or one in
  the editor area, is not in the stored layout, so the count never matched
  and every scan skipped the reading. Such terminals are now left out of the
  matching.

## [0.4.12] - 2026-12-17

### Fixed

- macOS: non-ASCII text in a command line is read as written again. 0.4.11
  ran `ps` in the C locale to get a start time that reads the same on every
  call, and there `ps` writes every non-ASCII byte as `M-x`. It now runs in
  `en_US.UTF-8`, where the start time reads the same and the text is kept.

## [0.4.11] - 2026-12-17

### Added

- In a window on the machine itself, the terminal
  arrangement is now recorded by itself, with no focus move: every scan reads
  the tabs and pane order VS Code stores in the workspace's `state.vscdb` and
  matches them to the terminals by shell start time. Splits, joins and panes
  dragged after a restore are picked up, and tabs keep their on-screen order.
  The stored file trails the screen by up to a few minutes, so a change made
  just before closing can be missed -- **Remember the terminal layout** still
  reads it at once. Remote windows keep the pane walk. On macOS the process
  table now states when each process started (`ps -o lstart`), which this
  reading needs and which also tells a reused pid from the shell it replaced.

### Fixed

- A project that was not opened for longer than `historyDays` no longer comes
  back empty. The window used to be counted from today, so the first scan after
  reopening such a project dropped every record and **Restore terminals** said
  there was nothing to bring back. It is now counted from the project's last
  use (the newest close on record).

## [0.4.10] - 2026-12-12

### Fixed

- Restoring conversations that another window still has open no longer
  writes this window's arrangement of them into the index. A project keeps
  one arrangement, and the copy built over a tunnel replaced what was
  remembered of the desktop's window, so every later restore reproduced the
  copy instead: two Antigravity panes side by side came back as Codex beside
  Antigravity. The arrangement of conversations that were closed is still
  written down as before.
- A Claude process left behind by a dead remote server no longer hides its
  conversation from the restore. Such a process can outlive its window by
  weeks, and it counted as the conversation "running right now", so the
  conversation was left out of every offer although it had been open in the
  window the day before. A process is now set aside when the conversation
  was opened in a terminal after that process started, by another one.
- A terminal where one agent was quit and another started kept the first
  agent's conversation id under the second one's name, for good. Quitting
  Claude and typing `codex` in the same terminal left a record that restored
  as `codex resume <the Claude conversation's id>`, which Codex refuses with
  `No saved session found`. The id is now dropped when the agent changes, and
  the new agent's own conversation is recorded once it has one.

### Added

- A window that stays open now says when another window starts a conversation
  on the same folder. The restore offer was made once, at startup, so a
  conversation started over a tunnel waited behind a number in the status bar
  when its owner sat back down at the machine itself. Each one is announced
  once, when the window is in front and in use, with `Restore…` leading to the
  usual picker. `promptOnStartup` off silences it too.
- A restore that had no remembered arrangement for two or more of the chosen
  conversations says so, and names the command that reads it. They were
  grouped by `restoreTerminalsPerTab` without a word, which looked like the
  arrangement having been remembered wrongly.

## [0.4.9] - 2026-12-10

### Added

- The `/handoff` link starts Antigravity too: `agent=antigravity` (or `agy`)
  types `agy --remote-control`, with `--conversation <id>` when `resume=1`
  names one and `-i '<prompt>'` for a first prompt. Its terminal is named
  `Antigravity` unless the link gives a title.
- **Show tracked terminals** shows an Antigravity conversation's last reply as
  well as the last prompt, read from the newest `PLANNER_RESPONSE` step in
  `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`.

## [0.4.8] - 2026-12-10

### Changed

- While another window has conversations open, the restore picker lists only
  those. The closed history used to follow them in the same list, so picking
  work up over a tunnel meant reading past days-old rows to find the five that
  were on the other screen. It now waits behind one last row, `Show N older
  conversations too…`: tick it and press Enter and the list comes back with
  everything in it and the ticks kept. The startup notification and the
  status-bar count announce what the picker shows. A window reopened with
  nothing open elsewhere lists its history as before.

### Added

- A conversation open in another window says which kind: `open in the
  machine's own window now` or `open in a remote window now (tunnel)`. Each
  window writes its kind (`local`, or VS Code's remote name) on the records it
  scans, as `window`. A window still running an older build writes none, and
  its rows read `open in another window now` until it is reloaded.
  **Show tracked terminals** tells this window's terminals (`open in this
  window`) from the other windows' the same way.

## [0.4.7] - 2026-12-10

### Fixed

- A conversation open in another window is recognised when that window still
  runs a build from before shell start times were recorded (0.4.3 and older).
  0.4.6 asked for a matching start time, such a window writes none, and so
  nothing of it was offered.

## [0.4.6] - 2026-12-10

### Changed

- Conversations open in another window on the same folder are offered, all of
  them and ticked, ahead of closed history. Carrying on from a laptop over a
  tunnel while the desktop's window is still open used to offer only what had
  been closed there -- days-old conversations -- and none of the ones in use,
  because a running conversation was never offered. A record counts as open in
  another window when its shell is in the process table and that window's scan
  wrote to it within the last few polls; a terminal of a window that was cut
  off, which is about to reconnect, is still left out. A conversation already
  in this window is not offered a second time. Restoring one starts a second
  agent on that conversation here while the first stays open over there.

## [0.4.5] - 2026-12-04

### Added

- A window opened by the `/handoff` link (the assistant hub's 開工) shows the
  restore picker straight away instead of the `Restore…` notification, so the
  rest of the project comes back with one Enter, still ticked and unticked by
  hand. A window opened by hand asks first, as before.

- Antigravity CLI (`agy`, Gemini) terminals are recorded and restored like
  Claude Code and Codex ones. The conversation is read from the terminal's
  own `agy` process: `--conversation <id>` on its command line, else the
  log under `~/.gemini/antigravity-cli/log/` whose first line names that
  process, and in it the conversation the owner last wrote to. Restoring
  runs `agy --conversation <id>` (`agy -c` when no id was learned); the
  picker shows the last prompt from `history.jsonl` and leaves a deleted
  conversation unticked. The `/focus` link takes an `agy:` key.

- Terminals another tool opened outside VS Code can be offered back. A
  record with `source: "hub"` in the project's index (the owner's assistant
  hub writes one for each conversation it starts in its own workspace, under
  a `hub:` key) is never marked closed by a scan, since it is not a VS Code
  terminal; while it is open it counts as a running conversation, and once
  its writer closes it the picker lists it with its `origin` and resumes it
  like any other.

### Fixed
- The picker ticked every conversation closed in the last 14 days, so each reopen meant hunting
  through finished work for the rows that mattered. Only the terminals that were open when the
  window last closed (or lost its connection) are ticked now; older conversations, and terminals
  closed by hand while the window stayed open, are still listed but left unticked. The status-bar
  count and the startup prompt count the same set.

- A conversation that is still running is no longer offered back, wherever it
  runs. A remote window that is closed or loses its connection leaves its
  terminals alive on the host, marked closed in the index; they come back one
  by one, some after the restore offer was already made, and Enter then
  started a second agent beside each. A closed record whose shell is still in
  the process table (same pid, same start) is now left out, and so is any
  conversation a live Claude process has published in `~/.claude/sessions`.

- A conversation the agent refuses to resume (`No conversation found with
  session ID`) is remembered as such and listed unticked from then on. Before,
  nothing recorded the failure, so the same row came back ticked at every
  reopen and failed the same way.

- Agent terminals whose conversation was never learned are one row per agent
  and folder. Each reopen that failed to learn the id left another record, and
  every one of them was ticked and opened the agent's own picker.

- A scan that cannot read the process table does nothing. It used to carry on
  with an empty one: every agent terminal went down as a plain shell (and was
  never offered back), every other window's record as dead, and a restore could
  take a busy terminal for an idle one.

- A command starting or ending in a terminal schedules a scan, so an agent
  started shortly before the window closes is recorded as one instead of
  waiting for the next poll.

- A terminal is no longer credited with another one's conversation on
  Windows. Two things let that happen after a window or a tunnel was closed
  hard: an orphaned process keeps naming its dead parent's pid, so once that
  pid went to a new shell the orphan read as the shell's child; and a killed
  Claude leaves its `~/.claude/sessions/<pid>.json` behind, which was believed
  for whichever process held the pid next. A process older than the parent it
  names is now not that parent's child, and a session record older than the
  process holding its pid is ignored.

- A VS Code server started from inside a Claude Code session (a tunnel
  launched by an agent) hands that session's marker to every terminal, and a
  Claude started there saves no transcript and publishes no session record --
  nothing it does can be resumed. The extension now blanks the marker for new
  terminals and says so once.

- A restored agent that fails before it ever draws its screen (`No
  conversation found with session ID`, a missing binary) no longer has a line
  of escape codes typed after it (`$e=[char]27; [Console]::Write("$e[?1049l…")`).
  The terminal reset used to follow any exit that was not a clean 0; now the
  agent's output is read as it runs, and the reset is typed only when a mouse,
  focus, alternate-screen or keyboard mode -- or a hidden cursor -- was
  actually left on. The exit code decides only when no output could be read.

- Remembered terminal layouts no longer break or scramble across Remote SSH,
  VS Code Tunnels, and reopens. Layout tabs are now keyed by stable
  conversation tokens (`s:<session>`) rather than ephemeral shell pids (with
  automatic resolution of older pid-keyed indexes); a stray empty shell no
  longer shatters a remembered multi-pane tab during restore; `spareTerminals`
  checks both shell integration and child processes so busy shells running
  user commands are never reused; layout probing subscribes before invoking
  focus commands and adapts timeouts for remote round-trips; startup waits for
  reconnecting remote terminals to settle and checks whether recorded shell
  pids are still alive on the host (leaving another open window's terminals
  and `source: "hub"` records alone); and `scan()` performs its index
  read-modify-write synchronously after async inspection so concurrent layout
  saves are never clobbered.

- Reading the arrangement no longer forgets the tabs of conversations that
  are closed but can still be restored: a walk sees only what is on screen,
  so what it reads is laid over the earlier reading instead of replacing it.
  And when the command's walk could not move focus to every terminal, it says
  so rather than reporting the degraded shape as remembered.

- A window opened by the `/handoff` link no longer offers back, ticked, the
  conversation that link is resuming, which Enter would have started a second
  time; nor does a restore type into the link's terminal while its agent is
  still starting.

- The restore picker no longer ticks rows that read as plain terminals. A
  conversation whose transcript is gone from this machine is listed unticked
  (`conversation not found on this machine`) instead of being resumed into an
  empty picker, and an untitled conversation is named by its transcript or as
  `Codex conversation 01a16871`, never by the shell's name (`powershell`).
  The startup prompt and the status-bar count agree with what Enter restores.

- `npm run test:vscode` puts the `vscode://` link handler back when the
  test VS Code has taken it. VS Code registers itself for `vscode://` links
  every time it starts, the downloaded test copy included, so after a test
  run every such link on the machine (the hub's hand-off links, the
  attention strip's focus links) started that copy as a second VS Code,
  which restored every window of the installed one. The handler is read
  before the run and written back after it, on Windows; elsewhere the
  handler is not a registry value and the test copy does not touch it.

### Documentation

- Using it over a VS Code Tunnel: carrying a desktop's agent conversations
  on to a laptop, and what the picker ticks.

## [0.4.2] - 2026-10-30

### Fixed

- Plain shells no longer come up ticked as conversations in the restore list
  on a remote Linux host. Records are keyed by shell pid, and a host that
  rebooted handed the same small pids out again: a fresh bash took over the
  record of the claude terminal that had its pid before, and since a record
  is never downgraded from an agent, it stayed a "conversation". The shell's
  start time is now recorded beside its pid (from `/proc` on Linux, from
  `Win32_Process` on Windows), and the same pid on a shell that started at
  another time is a new terminal. Records written before this have no start
  and are matched as before until they age out.

## [0.4.1] - 2026-10-29

### Fixed

- On Linux the process table is read from `/proc` rather than `ps`. procps
  `ps` prints every byte it cannot show in the current locale as `?`, so
  under a non-UTF-8 locale an agent started with a Chinese prompt was
  recorded with a mangled command line. `ps` remains the fallback where
  there is no `/proc` (macOS).
- The parked hand-off test spelt its folders the Windows way and failed on
  Linux, where the comparison is rightly case-sensitive; it now checks each
  platform's own rule.

## [0.4.0] - 2026-10-28

### Fixed

- A conversation's terminal no longer stays unusable after its agent crashes
  or is killed. Claude Code switches on mouse and focus reporting (and more)
  and switches them off only on a clean exit; after any other exit the shell
  that inherits the terminal prints every mouse move as `[<35;10;1M`. When
  the shell integration reports the agent's line ending with an exit that
  was not clean, a reset is typed into the terminal then, for PowerShell,
  cmd and POSIX shells alike; a terminal without shell integration carries
  the reset on the agent's own line. The resume line a restore types and the
  hand-off line from the hub are otherwise the agent's command alone -- a
  first cut had the reset on every line, which made `codex resume <id>` a
  screenful and the terminal's sticky scroll show it over the agent.

### Added

- A second URI, `vscode://geniuspudding.visual-impression/focus?session=...`
  (or `pid=...`, or `name=...`, optionally `&cwd=...`), brings a conversation's
  terminal to the front. Another program that knows a conversation finished
  -- the owner's attention strip -- can raise the VS Code window itself, but
  only this extension knows which terminal tab holds the conversation. The
  window that receives the link shows the terminal if it has it; otherwise
  the request is parked for twenty seconds for the window that does, which
  takes it when it is brought forward (and, when the link names a folder,
  that folder's window is brought forward). The link can show a terminal
  that exists and nothing else; a name is honoured only when exactly one
  terminal carries it.

## [0.3.4] - 2026-10-26

### Fixed

- Two bare `codex` terminals in one folder no longer swap conversations
  from scan to scan. Each terminal keeps the conversation it was recorded
  with while the same codex process runs in it; `codex resume <id>` on the
  command line always wins; only a terminal with neither is matched to the
  newest unclaimed rollout in its folder, and the whole window is seated in
  one pass so a claim cannot be stolen by a later terminal.
- The picker shows the last prompt of a long Codex conversation again. On a
  35 MB rollout the last prompt sat 2 MB from the end, past the 512 KB the
  preview read, and Codex's own `<environment_context>` blocks in the
  user's seat were taken for prompts. The tail read grows to 8 MB until a
  prompt the owner typed turns up, and tagged blocks are skipped.
- A Codex record carries the thread's name (from session_index.jsonl) as
  its title, so the picker and the restored terminal are named like a
  Claude one instead of `powershell`.
- Plain shells at the same folder with the same last command are one row,
  which is what a remote server restart under Remote SSH otherwise piles
  up.

## [0.3.3] - 2026-10-25

### Fixed

- A plain terminal no longer comes back twice in the index. Records were
  keyed by pid plus the shell path, which VS Code reports for a terminal it
  was asked to create and not for one it revived after a reload, so every
  reload opened a second record for the same shell. The key is the pid
  alone; a record under the old key is adopted on the next scan, and a key
  that last belonged to a terminal closed over a week ago is moved aside
  rather than reused.
- The restore picker ticks the agent terminals only, the number the
  startup prompt gave; plain shells are listed with their command but left
  unticked, and the prompt says how many there are.
- A shell whose recorded command is a resume -- including the first-byte
  swallowed ones 0.3.0 typed, `laude --resume …` -- is no longer offered;
  any command naming a conversation id is a resume and is never recorded.

## [0.3.2] - 2026-10-24

### Added

- The hand-off URI takes `project=…` as well as `task=…`; it is exported to
  the terminal as `ASSISTANT_HUB_PROJECT`, for a conversation opened on a
  development line rather than a ticket.

## [0.3.1] - 2026-10-24

### Fixed

- A resumed conversation's command, and a hand-off's, is typed only once
  the terminal's shell reports itself ready (or after four seconds for a
  shell without shell integration). Sent at creation, PowerShell swallowed
  the first byte and `claude --resume …` arrived as `laude --resume …`.

## [0.3.0] - 2026-10-24

### Added

- A URI, `vscode://geniuspudding.visual-impression/handoff`, through which
  another program opens a terminal in a folder and starts Claude Code or
  Codex there -- fresh, under a chosen session id, or resuming a known
  conversation -- with a first prompt and a ticket id in the environment.
  A request for a folder this window does not have is parked and the folder
  opened; the window that has it takes the request. The link names an
  agent, ids and a prompt and nothing else; the command is built by the
  extension.

## [0.2.0] - 2026-10-23

### Added

- Read the arrangement of the terminal panes, and rebuild it on restore. VS
  Code does not report which terminals share a tab, so the extension walks
  the panes with `focusNextPane` and watches where focus lands. The walk
  moves focus, and the API cannot say where focus was beforehand, so it runs
  on request: the command **Visual Impression: Remember the terminal
  layout**. `visualImpression.rememberLayout: onBlur` also reads by itself
  after the window has been out of focus for
  `visualImpression.rememberLayoutAfterSeconds`, stops the moment the window
  is in use again, and leaves focus in the terminal that was active. (An
  unreleased build read on every blur and always put focus in a terminal,
  which took keystrokes meant for an editor or a chat panel; that is gone.)
- A restore writes down the arrangement it built, so a project restored once
  keeps its layout across the next reopen without a walk.
- `visualImpression.restoreTerminalsPerTab` decides how restored terminals
  are grouped when there is no reading to go on. A list such as `[2, 1, 3]`
  states a shape per tab.
- `visualImpression.showPreviews` turns off the line of transcript shown in
  the picker, for a screen that is being shared.
- `visualImpression.stateDirectory` moves the index.
- The last command run in a plain terminal is recorded, and typed back into
  the restored terminal without running it.
- A status bar item with the number of conversations that can be brought
  back, so missing the startup notification costs nothing.

### Changed

- The index moved from `~/.wt-tabs/vscode` to `~/.visual-impression`. An
  index in the old place is moved there once, automatically.
- Restored terminals are split into one tab rather than opening a tab each.
- Conversations closed together are offered in the order they were on
  screen, not in the order their shells happened to exit.

### Fixed

- A window reload no longer offers back a conversation that is running in a
  terminal on screen, which would have started a second agent on it.
- One row per conversation in the picker, rather than one per window session.
- Panes restored into a tab come out in the order they were listed.
- The startup prompt no longer waits on a process scan.

## [0.1.0]

First working version: record which agent conversation is in which terminal,
per project, and offer them back when the project is reopened. Claude Code
and Codex, local and over Remote SSH.
