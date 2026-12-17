// The per-project index, on disk.
//
// This deliberately lives in a plain directory under the home directory,
// ~/.visual-impression, rather than in the extension's workspaceState. Two
// reasons: another tool can read it, so one command outside VS Code can still
// answer "where is all my work"; and a VS Code window that never reopens does
// not take its history with it. `visualImpression.stateDirectory` moves it.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type App = 'claude' | 'codex' | 'agy' | 'shell';

export interface TerminalRecord {
  /** Stable across scans: VS Code reuses neither name nor pid reliably. */
  key: string;
  name: string;
  cwd: string;
  shellPid: number | null;
  app: App;
  /** The agent conversation, when it could be established. */
  session: string | null;
  /** The agent's own name for the conversation, when it publishes one. */
  title: string | null;
  openedAt: string;
  lastSeen: string;
  closedAt: string | null;
  /**
   * The terminal was closed by hand while its window stayed open -- a decision, unlike a window
   * that was closed or a connection that dropped under it. Listed, never ticked.
   */
  closedByUser?: boolean;
  /** The last command run here, for a terminal that is not running an agent. */
  lastCommand: string | null;
  lastCommandAt: string | null;
  /** The agent process last seen in it; the same pid means the same conversation. */
  agentPid?: number | null;
  /**
   * When the shell process started, as the process table states it. A pid is
   * only an identity together with this: after a reboot a Linux host hands the
   * same small pids out again, and a new bash must not inherit the agent
   * conversation an earlier shell with that pid ran.
   */
  shellStarted?: string | null;
  /**
   * Written by another tool for a terminal it opened outside VS Code (the
   * assistant hub, for a conversation in its own window). Not a terminal of
   * this window: a scan never closes it, the writer does.
   */
  source?: 'hub' | null;
  /** Where it came from, in the writer's words, for the picker. */
  origin?: string | null;
  /**
   * When resuming this conversation was last tried and the agent said it has no such conversation.
   * It is still listed, unticked: offering it ticked again would fail again, on every reopen.
   */
  resumeFailedAt?: string | null;
  /**
   * The kind of window whose scan last saw it: `local` for a window on the machine itself, else
   * VS Code's name for the remote it was reached through (`tunnel`, `ssh-remote`, ...). Absent on
   * records written by a build older than 0.4.8.
   */
  window?: string | null;
  /** Position in `window.terminals` when last scanned, so restore order follows the screen rather than history order. */
  order?: number;
}

/** The arrangement of the panes, as last read off the screen. */
export interface LayoutRecord {
  /** Each tab's terminals, by layout token (`s:<session>` when known, else record key), in pane order. */
  tabs: string[][];
  at: string;
}

export interface WorkspaceIndex {
  version: 1;
  folder: string;
  updatedAt: string;
  terminals: TerminalRecord[];
  /** Absent until a layout has been read; see layout.ts for why it is hard. */
  layout?: LayoutRecord;
}

/** Set from `visualImpression.stateDirectory`; empty means the default. */
let override = '';

export function setStateDir(dir: string): void {
  const trimmed = (dir || '').trim();
  override = trimmed.startsWith('~')
    ? path.join(os.homedir(), trimmed.slice(1))
    : trimmed;
}

export function stateDir(): string {
  return override || path.join(os.homedir(), '.visual-impression');
}

/**
 * Where this lived before the extension had a name of its own: beside the
 * Windows terminal tool it grew out of. Indexes found there are moved on
 * first use, once, rather than left behind for a tool to read as current.
 */
export function legacyStateDir(): string {
  return path.join(os.homedir(), '.wt-tabs', 'vscode');
}

/** Returns the path it moved, for the log line, or null if there was none. */
export function migrateLegacyIndex(folder: string): string | null {
  const from = path.join(legacyStateDir(), slugFor(folder) + '.json');
  const to = indexPath(folder);
  try {
    if (!fs.existsSync(from) || fs.existsSync(to)) {
      return null;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      fs.renameSync(from, to);
    } catch {
      // A different volume, or a lock: copying still leaves the index usable.
      fs.copyFileSync(from, to);
      fs.unlinkSync(from);
    }
    return from;
  } catch {
    return null;
  }
}

/**
 * Claude encodes a workspace path by replacing ':' and '\' with '-'. Reusing
 * exactly that means a human reading ~/.wt-tabs/vscode can line the files up
 * against ~/.claude/projects without a lookup table.
 */
export function slugFor(folder: string): string {
  return folder.replace(/[:\\/]/g, '-');
}

export function indexPath(folder: string): string {
  return path.join(stateDir(), slugFor(folder) + '.json');
}

export function readIndex(folder: string): WorkspaceIndex {
  const empty: WorkspaceIndex = {
    version: 1,
    folder,
    updatedAt: new Date().toISOString(),
    terminals: [],
  };
  try {
    const raw = fs.readFileSync(indexPath(folder), 'utf8');
    const parsed = JSON.parse(raw) as WorkspaceIndex;
    if (!parsed || !Array.isArray(parsed.terminals)) {
      return empty;
    }
    parsed.folder = folder;
    return parsed;
  } catch {
    return empty;
  }
}

export function writeIndex(ix: WorkspaceIndex): void {
  ix.updatedAt = new Date().toISOString();
  const file = indexPath(ix.folder);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write-then-rename: `wts` may be reading this file at any moment, and a
  // half-written index reads as a corrupt one.
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(ix, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * Forget terminals that closed more than `days` before the project was last used -- not before
 * today. Counting from today emptied a project on the very scan that reopened it: one left alone
 * for a month had every record past the window, so the picker had nothing to bring back and the
 * saved layout pointed at records that were gone (MandpopDataset, closed 2026-11-07, opened
 * 2026-12-11). The newest close in the index is when the project was last used.
 */
export function pruneHistory(ix: WorkspaceIndex, days: number): void {
  const closes = ix.terminals.map((t) => (t.closedAt ? Date.parse(t.closedAt) : NaN)).filter((at) => !Number.isNaN(at));
  if (!closes.length) {
    return;
  }
  const cutoff = Math.max(...closes) - days * 86400_000;
  ix.terminals = ix.terminals.filter((t) => {
    if (!t.closedAt) {
      return true;
    }
    const at = Date.parse(t.closedAt);
    return Number.isNaN(at) || at >= cutoff;
  });
}

/**
 * What `Restore terminals` may offer: closed records, minus anything whose
 * terminal is on screen right now, newest first.
 *
 * The second test is not redundant. A window reload reconnects its terminals
 * under their original pids, so a record is marked closed on activation and is
 * live again a moment later; offering that back would start a second agent on
 * a conversation already running in the terminal next door.
 */
/** Closes further apart than this were two separate decisions, not one. */
const BATCH_MS = 120_000;

/**
 * Newest group of closures first, and inside a group the order the terminals
 * were on screen.
 *
 * Sorting purely by close time looked right and was not: closing a window
 * stamps each terminal as its own event, milliseconds apart in whatever order
 * the shells happen to exit, so four panes came back shuffled. Those four
 * closures are one event. Within it the index order is the better answer --
 * records are appended in `window.terminals` order, which for terminals VS
 * Code revived is its own layout order, left to right.
 */
function orderForScreen(rows: { t: TerminalRecord; at: number }[]): TerminalRecord[] {
  const byTime = [...rows].sort(
    (a, b) => Date.parse(b.t.closedAt as string) - Date.parse(a.t.closedAt as string),
  );
  let batch = 0;
  let previous = Number.NaN;
  const grouped = byTime.map((r) => {
    const closed = Date.parse(r.t.closedAt as string);
    if (previous - closed > BATCH_MS) {
      batch++;
    }
    previous = closed;
    return { ...r, batch };
  });
  grouped.sort((a, b) => a.batch - b.batch || (a.t.order ?? a.at) - (b.t.order ?? b.at) || a.at - b.at);
  return grouped.map((r) => r.t);
}

/**
 * Records are keyed by the shell's pid and nothing else. Earlier builds appended
 * the shell path, which VS Code reports for a terminal it was asked to create
 * and not for one it revived after a reload -- so the same terminal came back
 * under a second key, and the index grew a twin of every plain shell.
 */
export function keyForPid(pid: number): string {
  return String(pid);
}

/** A week: longer than any reload, shorter than a pid is likely to come round again. */
const RELOAD_MS = 7 * 24 * 60 * 60_000;

function renameRecord(ix: WorkspaceIndex, rec: TerminalRecord, key: string): void {
  for (const tab of ix.layout?.tabs ?? []) {
    for (let i = 0; i < tab.length; i++) {
      if (tab[i] === rec.key) {
        tab[i] = key;
      }
    }
  }
  rec.key = key;
}

/**
 * The record a terminal on screen belongs to, or undefined for a terminal the
 * index has not met. Its own key first; failing that a record from before pids
 * were the whole key (`pid:shell path`), renamed so the next scan finds it
 * directly. A record is somebody else's -- pids come round again -- when it
 * was closed longer ago than a reload takes, or when it knows when its shell
 * started and the shell on screen started at another time; its key is then
 * moved aside so the new terminal can have it. `started` is the shell's start
 * as the process table states it, or undefined where it cannot be read.
 */
export function findRecord(
  ix: WorkspaceIndex,
  key: string,
  pid: number,
  nowMs: number,
  started?: string,
): TerminalRecord | undefined {
  const recent = (t: TerminalRecord): boolean =>
    !t.closedAt || nowMs - Date.parse(t.closedAt) <= RELOAD_MS;
  const sameProcess = (t: TerminalRecord): boolean => !started || !t.shellStarted || t.shellStarted === started;
  const exact = ix.terminals.find((t) => t.key === key);
  if (exact) {
    if (recent(exact) && sameProcess(exact)) {
      return exact;
    }
    // A record still marked open belonged to a shell that is gone without a
    // close being seen (the host went down): it closed when it was last seen.
    if (!exact.closedAt) {
      exact.closedAt = exact.lastSeen;
    }
    renameRecord(ix, exact, `${key}#${exact.closedAt}`);
  }
  const legacy = ix.terminals.filter((t) => t.key.startsWith(`${pid}:`) && recent(t) && sameProcess(t)).pop();
  if (legacy) {
    renameRecord(ix, legacy, key);
  }
  return legacy;
}

/**
 * When this project's terminals were last being watched: the newest moment any record of this
 * extension's was seen open or marked closed. Read as a window starts, before it writes anything,
 * this is when the window before it went away -- closed, reloaded, or cut off.
 */
export function lastActivity(ix: WorkspaceIndex): number | undefined {
  let newest: number | undefined;
  for (const t of ix.terminals) {
    if (t.source === 'hub') {
      continue;
    }
    const at = Date.parse(t.closedAt ?? t.lastSeen);
    if (!Number.isNaN(at) && (newest === undefined || at > newest)) {
      newest = at;
    }
  }
  return newest;
}

/**
 * Whether a closed record is one of the terminals that were open when the previous window went
 * away at `endedAt` -- the set a bare Enter should bring back. Everything older is history: a
 * conversation finished days ago is still listed, but nobody should have to untick it on every
 * reopen, or remember which rows were the live ones. A terminal closed by hand is history too.
 * With no `endedAt` (nothing was recorded before this window) there is nothing to tell apart.
 */
export function openAtLastClose(rec: TerminalRecord, endedAt: number | undefined): boolean {
  if (rec.closedByUser) {
    return false;
  }
  if (endedAt === undefined || !rec.closedAt) {
    return true;
  }
  const at = Date.parse(rec.closedAt);
  return Number.isNaN(at) || at >= endedAt - BATCH_MS;
}

/**
 * Whether a record is a terminal open in another window right now -- the desktop's own window,
 * seen from a tunnel or SSH window on the same folder. `openElsewhere` is the caller's proof (its
 * shell is in the process table and its window is still writing to the index); a record on this
 * window's screen, one another tool owns, and a plain shell are never that.
 */
function isOpenElsewhere(
  t: TerminalRecord,
  openKeys: ReadonlySet<string>,
  openElsewhere: (t: TerminalRecord) => boolean,
): boolean {
  return !t.closedAt && t.source !== 'hub' && t.app !== 'shell' && !openKeys.has(t.key) && openElsewhere(t);
}

export function restorable(
  ix: WorkspaceIndex,
  openKeys: ReadonlySet<string> = new Set(),
  busy: ReadonlySet<string> = new Set(),
  shellAlive: (t: TerminalRecord) => boolean = () => false,
  openElsewhere: (t: TerminalRecord) => boolean = () => false,
  starting: ReadonlySet<string> = new Set(),
): TerminalRecord[] {
  // Conversations open in another window on this folder come first, and all of them: carrying on
  // from another computer means picking up what is on the other screen now, not what was closed
  // there last week. Only a conversation already in this window, or being started in it this
  // moment (`starting`), is held back -- a second terminal on it here would be a duplicate.
  const here = new Set([
    ...starting,
    ...ix.terminals
      .filter((t) => !t.closedAt && t.session && (openKeys.has(t.key) || t.source === 'hub'))
      .map((t) => t.session as string),
  ]);
  const elsewhere = ix.terminals
    .map((t, at) => ({ t, at }))
    .filter(({ t }) => isOpenElsewhere(t, openKeys, openElsewhere))
    .filter(({ t }) => !t.session || !here.has(t.session))
    .sort((a, b) => (a.t.order ?? a.at) - (b.t.order ?? b.at) || a.at - b.at)
    .map(({ t }) => t);

  // A closed record's conversation that is running right now is not something to bring back,
  // whichever terminal happens to be holding it. `busy` names the ones no record says are open:
  // a hand-off being started, a Claude running outside VS Code.
  const live = new Set([
    ...busy,
    ...starting,
    ...ix.terminals.filter((t) => !t.closedAt && t.session).map((t) => t.session as string),
  ]);
  const closed = orderForScreen(
    ix.terminals
      .map((t, at) => ({ t, at }))
      .filter(({ t }) => t.closedAt && !openKeys.has(t.key))
      // A record can be marked closed while its shell lives on: a remote window that was closed
      // or lost its connection leaves its terminals running on the host, and they come back one
      // by one, some of them after the offer was made. Bringing such a conversation "back" would
      // start a second agent on it beside the first.
      .filter(({ t }) => !shellAlive(t))
      // A shell that ran nothing has nothing to restore. VS Code revives those
      // itself, with their directory and their scrollback, and offering a
      // fourth empty prompt alongside is noise. The command is judged again
      // here, so a record written under an older rule drops out too.
      .filter(({ t }) => t.app !== 'shell' || (t.lastCommand && isWorthRecording(t.lastCommand)))
      .filter(({ t }) => !t.session || !live.has(t.session)),
  );
  const rows = [...elsewhere, ...closed];

  // One row per conversation. Records are keyed by pid, so every reopen of
  // the window writes the same conversation again under a new key; the newest
  // is the one to offer, and offering the others would put several terminals
  // on one conversation. A plain shell is one row per folder and command for
  // the same reason: over SSH every restart of the remote server leaves a
  // fresh record of the same shell.
  const seen = new Set<string>();
  return rows.filter((t) => {
    // An agent whose conversation was never learned is one row per agent and folder too: all
    // any of them can do is open the agent's own picker, and every reopen that fails to learn the
    // id leaves another such record behind.
    const where = (t.cwd || '').replace(/[\\/]+$/, '').toLowerCase();
    const key = t.session
      ? `s:${t.session}`
      : t.app === 'shell'
        ? `p:${where}|${(t.lastCommand || '').trim()}`
        : `a:${t.app}|${where}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

/**
 * What of an offer is on screen at first. While another window has conversations open, those are
 * the whole list: picking work up from another computer means taking what is on the other screen
 * now, and closed history beside it is rows to read past. `older` is that history, one step away.
 * With nothing open elsewhere (the window was closed and is reopened) everything is shown, as
 * before.
 */
export function splitOffer(rows: TerminalRecord[]): { shown: TerminalRecord[]; older: TerminalRecord[] } {
  const open = rows.filter((t) => !t.closedAt);
  return open.length ? { shown: open, older: rows.filter((t) => t.closedAt) } : { shown: rows, older: [] };
}

/**
 * Whether a conversation was picked up again in a terminal after the Claude process `pid` started
 * on it, by a different process. That process is then a leftover, not where the conversation is
 * being used: a remote server that dies does not always take its terminals' agents with it, and
 * one can sit on a workstation for weeks. Counting it as "running right now" hid the conversation
 * from every restore from then on, though it had been open in the window the day before.
 * A Claude started after the last terminal that held the conversation (outside VS Code, or by a
 * hand-off) is not a leftover, and still keeps the conversation off the list.
 */
export function resumedSince(
  ix: WorkspaceIndex,
  session: string,
  pid: number,
  startedAt: number | undefined,
): boolean {
  if (typeof startedAt !== 'number') {
    return false;
  }
  return ix.terminals.some(
    (t) => t.session === session && t.agentPid != null && t.agentPid !== pid && Date.parse(t.openedAt) > startedAt,
  );
}

/**
 * A terminal's record takes on the agent now running in it. A conversation id belongs to the agent
 * that wrote it: when Claude is quit and Codex typed into the same terminal, Claude's id must not
 * stay behind under Codex's name. It did, and then looked like the conversation that codex "was
 * recorded with", so it was never replaced and the restore typed `codex resume <a Claude id>`.
 * A plain shell changes nothing: an agent that has exited is still what the terminal is worth
 * restoring.
 */
export function adoptAgent(rec: Pick<TerminalRecord, 'app' | 'session' | 'title' | 'resumeFailedAt'>, app: App): void {
  if (app === 'shell') {
    return;
  }
  if (rec.app !== 'shell' && rec.app !== app) {
    rec.session = null;
    rec.title = null;
    rec.resumeFailedAt = null;
  }
  rec.app = app;
}

/**
 * The conversations another window has open that this window has not been told about yet.
 * `told` holds layout tokens, so a conversation announced once stays announced when its shell is
 * restarted under a new pid.
 */
export function unannounced(rows: readonly TerminalRecord[], told: ReadonlySet<string>): TerminalRecord[] {
  return rows.filter((t) => !t.closedAt && !told.has(layoutToken(t)));
}

/**
 * The chosen conversations no remembered tab mentions. A restore places those by the
 * `restoreTerminalsPerTab` setting, which is a guess at the arrangement and not a memory of it.
 */
export function withoutArrangement<T extends Pick<TerminalRecord, 'key' | 'session'>>(
  chosen: readonly T[],
  tabs: readonly (readonly string[])[],
): T[] {
  const placed = new Set(tabs.flat());
  return chosen.filter((t) => !placed.has(layoutToken(t)));
}

/** Note on every record of a conversation that the agent refused to resume it. Returns whether any changed. */
export function markResumeFailed(ix: WorkspaceIndex, session: string, at: string): boolean {
  let touched = false;
  for (const t of ix.terminals) {
    if (t.session === session && t.resumeFailedAt !== at) {
      t.resumeFailedAt = at;
      touched = true;
    }
  }
  return touched;
}

/**
 * Whether a command is worth putting back on the prompt when the terminal
 * returns. Navigation and screen-clearing are not: the restored terminal
 * already opens in the right directory, and offering `clear` back would only
 * displace something useful. The resume commands this extension itself sends
 * are skipped too, so a restore does not record itself.
 */
export function isWorthRecording(command: string): boolean {
  const trimmed = (command || '').trim();
  if (!trimmed || trimmed.length > 2000) {
    return false;
  }
  // ...including as they arrived when PowerShell swallowed the first byte (0.3.0),
  // and any command that names a conversation id: that is a resume, however spelt.
  if (/^(c?laude\s+(--resume|-c)|c?odex\s+resume)\b/i.test(trimmed)) {
    return false;
  }
  if (/(?:^|\s)(?:--resume|resume|--session-id)\s+[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmed)) {
    return false;
  }
  const verb = trimmed.split(/\s+/)[0].toLowerCase();
  return !['cd', 'ls', 'll', 'dir', 'pwd', 'clear', 'cls', 'exit', 'logout'].includes(verb);
}

/** Where one restored conversation goes. */
export type Placement =
  /** Into a terminal VS Code revived by itself, which is already in a pane. */
  | { kind: 'reuse' }
  /** Into a terminal of its own, in a new tab. */
  | { kind: 'tab' }
  /** Split beside the previous restored one; `parent` indexes the same plan. */
  | { kind: 'split'; parent: number };

/**
 * How many panes each new tab gets. A single number repeats; a list gives the
 * tabs their own sizes, and its last entry repeats once the list runs out, so
 * `[2, 1]` is two, then one, then one, then one.
 */
export type TabSizes = number | number[];

function sizeOfTab(perTab: TabSizes, tab: number): number {
  if (typeof perTab === 'number') {
    return clampSize(perTab);
  }
  if (!perTab.length) {
    return 1;
  }
  return clampSize(perTab[Math.min(tab, perTab.length - 1)]);
}

function clampSize(n: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
}

/**
 * Stable token for a terminal in `ix.layout.tabs`. A conversation keeps its
 * session id across reopens, reuses and remote reconnects even when its shell
 * pid changes; terminals without a session fall back to their record key.
 */
export function layoutToken(rec: Pick<TerminalRecord, 'key' | 'session'>): string {
  return rec.session ? `s:${rec.session}` : rec.key;
}

/**
 * Resolve raw pid keys inside `tabs` to stable `s:<session>` tokens whenever
 * `terminals` knows a session for that key, and deduplicate keeping the first
 * occurrence (newest tabs come first after `mergeLayout`). Keeps indexes
 * written by earlier versions working without losing their arrangement.
 */
export function resolveLayoutTabs(
  tabs: readonly (readonly string[])[],
  terminals: readonly Pick<TerminalRecord, 'key' | 'session'>[],
): string[][] {
  const byKey = new Map<string, string>();
  for (const t of terminals) {
    if (t.session) {
      byKey.set(t.key, `s:${t.session}`);
    }
  }
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const tab of tabs) {
    const group: string[] = [];
    for (const raw of tab) {
      const token = raw.startsWith('s:') ? raw : (byKey.get(raw) ?? raw);
      if (!seen.has(token)) {
        seen.add(token);
        group.push(token);
      }
    }
    if (group.length) {
      out.push(group);
    }
  }
  return out;
}

/** Every layout token (both record key and `s:<session>`) still backed by a known record. */
export function knownLayoutTokens(terminals: readonly Pick<TerminalRecord, 'key' | 'session'>[]): Set<string> {
  const known = new Set<string>();
  for (const t of terminals) {
    known.add(t.key);
    if (t.session) {
      known.add(`s:${t.session}`);
    }
  }
  return known;
}

/**
 * Mark records still recorded as open as closed when they are neither on screen
 * in this window nor still running in the host's process table. Records written
 * by another tool (`source: 'hub'`) are never touched here.
 */
export function closeDeadRecords(
  ix: WorkspaceIndex,
  openKeys: ReadonlySet<string>,
  isAlive: (rec: TerminalRecord) => boolean,
  ownedKeys: ReadonlySet<string> = new Set(),
  closedAtNow?: string,
): boolean {
  let touched = false;
  for (const t of ix.terminals) {
    if (t.closedAt || t.source === 'hub' || openKeys.has(t.key)) {
      continue;
    }
    if (!ownedKeys.has(t.key) && isAlive(t)) {
      continue;
    }
    t.closedAt = ownedKeys.has(t.key) && closedAtNow ? closedAtNow : t.lastSeen;
    touched = true;
  }
  return touched;
}

/**
 * Where each chosen record goes, and in what order to open them.
 *
 * When enough revived shells exist to cover every chosen conversation, reuse
 * all of them in layout order so VS Code's revived split arrangement survives.
 * When fewer spare shells exist (for example, a single default shell in a new
 * Remote SSH or Tunnel window), a remembered multi-pane tab is NEVER torn
 * apart across `reuse` and newly opened panes -- VS Code cannot split off an
 * already-open terminal, so tearing a group would shatter the tab. Spares are
 * still used for remembered single-pane tabs and unremembered terminals.
 *
 * `tabs` is the arrangement read off the screen while the project was last
 * open (see layout.ts), by layout token (`s:<session>` or record key). It
 * decides which conversations share a tab and in what order, which is why the
 * order to open them in is part of the answer: the remembered arrangement, not
 * the picker, settles that. Records it says nothing about -- a conversation
 * from an older session, or one whose terminal was never read -- follow at the
 * end in tabs of `perTab`, which is also what happens when there is no reading
 * at all.
 *
 * Each split names the pane before it, never the tab's first pane. VS Code
 * inserts a split immediately after its parent, so hanging everything off
 * the first pane builds the tab backwards: 1, 2, 3 comes out as 1, 3, 2.
 */
export function planByLayout(
  keys: readonly string[],
  tabs: readonly (readonly string[])[],
  spares: number,
  perTab: TabSizes = 3,
): { order: number[]; plan: Placement[] } {
  const slot = new Map<string, number[]>();
  keys.forEach((k, i) => {
    const q = slot.get(k);
    if (q) {
      q.push(i);
    } else {
      slot.set(k, [i]);
    }
  });
  const take = (k: string): number | undefined => slot.get(k)?.shift();

  const remembered: number[][] = [];
  for (const tab of tabs) {
    const g: number[] = [];
    for (const k of tab) {
      const i = take(k);
      if (i !== undefined) {
        g.push(i);
      }
    }
    if (g.length) {
      remembered.push(g);
    }
  }

  const placed = new Set(remembered.flat());
  const rest = keys.map((_, i) => i).filter((i) => !placed.has(i));
  const spare = Math.max(0, Math.min(keys.length, Math.floor(spares)));

  if (spare >= keys.length) {
    const order = [...remembered.flat(), ...rest];
    return { order, plan: order.map(() => ({ kind: 'reuse' as const })) };
  }

  const order: number[] = [];
  const plan: Placement[] = [];
  let sparesLeft = spare;

  for (const g of remembered) {
    if (g.length === 1 && sparesLeft > 0) {
      order.push(g[0]);
      plan.push({ kind: 'reuse' });
      sparesLeft--;
      continue;
    }
    let previous = -1;
    for (const i of g) {
      order.push(i);
      if (previous < 0) {
        plan.push({ kind: 'tab' });
        previous = plan.length - 1;
      } else {
        plan.push({ kind: 'split', parent: previous });
        previous = plan.length - 1;
      }
    }
  }

  // Terminals being reused are already in a pane of their own, so they are
  // set aside before the remainder is cut into tabs -- otherwise a reused
  // one would take up a slot and leave a tab short.
  const reuseRest = Math.min(sparesLeft, rest.length);
  for (let r = 0; r < reuseRest; r++) {
    order.push(rest[r]);
    plan.push({ kind: 'reuse' });
  }
  let tabIndex = remembered.length;
  for (let r = reuseRest; r < rest.length; ) {
    const size = sizeOfTab(perTab, tabIndex);
    tabIndex++;
    let previous = -1;
    for (let j = r; j < Math.min(r + size, rest.length); j++) {
      order.push(rest[j]);
      if (previous < 0) {
        plan.push({ kind: 'tab' });
        previous = plan.length - 1;
      } else {
        plan.push({ kind: 'split', parent: previous });
        previous = plan.length - 1;
      }
    }
    r += size;
  }

  return { order, plan };
}

/**
 * The arrangement a restore built itself, read off its own plan rather than
 * off the screen: the terminals opened as splits of one another share a tab.
 * `keys[i]` is the record key of the terminal opened for `plan[i]`, or
 * undefined if it never reported a pid. Reused terminals are left out --
 * their tab is one VS Code revived, and cannot be seen.
 *
 * This is what keeps a restored project's arrangement across the next close
 * and reopen without a walk, as long as nobody rearranged it by hand.
 */
export function layoutOfPlan(
  keys: readonly (string | undefined)[],
  plan: readonly Placement[],
): string[][] {
  const tabs: string[][] = [];
  const tabOf: number[] = []; // plan index -> index into tabs
  plan.forEach((where, i) => {
    if (where.kind === 'reuse') {
      return;
    }
    let tab = where.kind === 'split' ? tabOf[where.parent] : undefined;
    if (tab === undefined) {
      tab = tabs.push([]) - 1;
    }
    tabOf[i] = tab;
    const key = keys[i];
    if (key) {
      tabs[tab].push(key);
    }
  });
  return tabs.filter((t) => t.length);
}

/**
 * The tokens of a restore's plan that may be written down as the arrangement: not those of a
 * conversation another window still has open. That window is where its arrangement is decided,
 * and a restore here placed it by a guess or by an older reading; writing the guess back replaced
 * what was remembered of the other window, and the next restore copied the guess.
 */
export function ownArrangement(
  tokens: readonly (string | undefined)[],
  recs: readonly Pick<TerminalRecord, 'closedAt'>[],
): (string | undefined)[] {
  return tokens.map((t, i) => (recs[i]?.closedAt ? t : undefined));
}

/**
 * A fresh partial reading on top of an older one. The fresh tabs come first;
 * the old ones follow, trimmed to the terminals the index still knows, since
 * a tab that mentions nothing restorable is dead weight.
 */
export function mergeLayout(
  fresh: readonly (readonly string[])[],
  old: readonly (readonly string[])[],
  known: ReadonlySet<string>,
): string[][] {
  const mentioned = new Set(fresh.flat());
  const kept = old
    .map((tab) => tab.filter((k) => known.has(k) && !mentioned.has(k)))
    .filter((tab) => tab.length);
  return [...fresh.map((t) => [...t]), ...kept];
}

export function deleteIndex(folder: string): void {
  try {
    fs.unlinkSync(indexPath(folder));
  } catch {
    /* already gone */
  }
}
