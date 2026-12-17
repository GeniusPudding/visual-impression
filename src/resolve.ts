// Which conversation is this terminal driving?
//
// The terminal-side matcher in bin\wt-snapshot-scan.ps1 has to DROP every
// rollout marked `source: vscode`, because those belong to a window it cannot
// see into. Here the test is exactly inverted: this extension IS that window,
// so `source: vscode` is the signal rather than the disqualifier.
//
// Everything else carries over, including the rule that an ambiguous match
// records nothing. Resuming the wrong conversation is far worse than offering
// the agent's own picker.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { App } from './store';
import { Proc, descendants, listProcesses } from './procs';

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

export interface Resolved {
  app: App;
  session: string | null;
  title: string | null;
  /** The agent process itself, so a later scan can tell the same run from a new one. */
  agentPid: number | null;
  /** The session came from the agent's own word (its command line or its pid map), not a guess. */
  explicit: boolean;
}

/**
 * What runs in the terminal under `shellPid`, and the conversation when the
 * agent states it outright. A Codex terminal that does not -- a bare `codex`
 * -- is left with no session here: which rollout is its is settled across the
 * whole window at once by settleCodexSessions, not terminal by terminal.
 */
export async function resolveTerminal(shellPid: number, cwd: string): Promise<Resolved> {
  void cwd;
  const procs = await listProcesses();
  const kids = descendants(procs, shellPid);

  const claude = kids.find(isClaude);
  if (claude) {
    const m = readClaudeSession(claude);
    const session = m?.sessionId ?? fromCommandLine(claude);
    return { app: 'claude', session, title: m?.name ?? null, agentPid: claude.pid, explicit: Boolean(session) };
  }

  const codex = kids.find(isCodex);
  if (codex) {
    const session = fromCommandLine(codex);
    return { app: 'codex', session, title: codexThreadName(session), agentPid: codex.pid, explicit: Boolean(session) };
  }

  const agy = kids.find(isAgy);
  if (agy) {
    // The log names whichever process hosts agy's server; that is agy itself
    // where it has been seen, and one of its children would do as well.
    const pids = new Set([agy.pid, ...descendants(procs, agy.pid).map((p) => p.pid)]);
    const session = resolveAgySession(agy.commandLine, pids);
    return { app: 'agy', session, title: null, agentPid: agy.pid, explicit: Boolean(session) };
  }

  return { app: 'shell', session: null, title: null, agentPid: null, explicit: false };
}

export interface CodexSeat {
  key: string;
  cwd: string;
  /** `codex resume <uuid>` on the command line: not up for discussion. */
  explicit: string | null;
  /** What this terminal was recorded as last time, while the same codex process is still in it. */
  sticky: string | null;
}

/**
 * Which conversation each Codex terminal in the window is driving. The ones
 * that say so (command line) are seated first, then the ones that keep the
 * seat they had -- a terminal's conversation does not change while the same
 * codex is running in it -- and only then are the rest matched to the newest
 * unclaimed rollout in their folder.
 *
 * Found on 2026-10-26: two bare `codex` terminals in one folder swapped
 * conversations from scan to scan, because the first terminal in window
 * order always took whichever rollout had been written to most recently.
 * A restore then put each conversation back in the other one's place.
 */
export function settleCodexSessions(
  seats: readonly CodexSeat[],
  rows: readonly Rollout[],
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const claimed = new Set<string>();
  for (const s of seats) {
    if (s.explicit) {
      out.set(s.key, s.explicit);
      claimed.add(s.explicit);
    }
  }
  for (const s of seats) {
    if (!out.has(s.key) && s.sticky && !claimed.has(s.sticky)) {
      out.set(s.key, s.sticky);
      claimed.add(s.sticky);
    }
  }
  for (const s of seats) {
    if (out.has(s.key)) {
      continue;
    }
    const picked = pickCodexRollout(rows, s.cwd, claimed);
    out.set(s.key, picked);
    if (picked) {
      claimed.add(picked);
    }
  }
  return out;
}

/** Codex names each thread in session_index.jsonl rather than in the rollout. */
export function codexThreadName(sessionId: string | null): string | null {
  if (!sessionId) {
    return null;
  }
  const idx = path.join(os.homedir(), '.codex', 'session_index.jsonl');
  let raw: string;
  try {
    raw = fs.readFileSync(idx, 'utf8');
  } catch {
    return null;
  }
  let name: string | null = null;
  for (const line of raw.split('\n')) {
    if (!line.includes(sessionId)) {
      continue;
    }
    try {
      const o = JSON.parse(line) as { id?: string; thread_name?: string };
      if (o.id === sessionId && o.thread_name) {
        name = o.thread_name;
      }
    } catch {
      /* a partially written line at the end of the file */
    }
  }
  return name;
}

function isClaude(p: Proc): boolean {
  if (/^claude(\.exe)?$/i.test(p.name)) {
    return true;
  }
  return /\bnode(\.exe)?$/i.test(p.name) && /[\\/]claude(-code)?[\\/]/i.test(p.commandLine);
}

function isCodex(p: Proc): boolean {
  if (/^codex(\.exe)?$/i.test(p.name)) {
    return true;
  }
  return /\bnode(\.exe)?$/i.test(p.name) && /[\\/]codex[\\/]/i.test(p.commandLine);
}

/** The Antigravity CLI: one native binary, `agy` (`agy.exe` on Windows). */
function isAgy(p: Proc): boolean {
  return /^agy(\.exe)?$/i.test(p.name);
}

function fromCommandLine(p: Proc): string | null {
  const m = UUID.exec(p.commandLine);
  return m ? m[0] : null;
}

// ----------------------------------------------------------------- claude --

interface ClaudeSession {
  pid: number;
  sessionId: string;
  cwd: string;
  name?: string;
  /** When the session began, in ms since 1970. */
  startedAt?: number;
  updatedAt?: number;
  status?: string;
}

/**
 * Claude publishes a live pid -> session map. When it is there, it is the truth -- for the process
 * that wrote it. A Claude that is killed (a closed window, a dropped tunnel) leaves its record
 * behind, and one that never writes one (a session started inside another, or still at the trust
 * prompt) can be handed the dead one's pid: the record then names a stranger's conversation.
 */
function readClaudeSession(proc: Proc): ClaudeSession | null {
  try {
    const file = path.join(os.homedir(), '.claude', 'sessions', `${proc.pid}.json`);
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as ClaudeSession;
    return recordPredates(m.startedAt, proc.started) ? null : m;
  } catch {
    return null;
  }
}

/**
 * Every Claude conversation running on this machine right now, in any window or terminal: the
 * session each live Claude process has published. A conversation on this list is not one to bring
 * back, wherever it is running.
 */
export function liveClaudeSessions(
  procs: readonly Proc[],
  dir: string = path.join(os.homedir(), '.claude', 'sessions'),
  // A process left behind is not where the conversation is being used: see `resumedSince`.
  leftBehind: (session: string, pid: number, startedAt: number | undefined) => boolean = () => false,
): Set<string> {
  const out = new Set<string>();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    const proc = m ? byPid.get(Number(m[1])) : undefined;
    if (!proc || !isClaude(proc)) {
      continue;
    }
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as ClaudeSession;
      if (
        rec.sessionId &&
        !recordPredates(rec.startedAt, proc.started) &&
        !leftBehind(rec.sessionId, proc.pid, rec.startedAt)
      ) {
        out.add(rec.sessionId);
      }
    } catch {
      /* half-written or gone */
    }
  }
  return out;
}

/** Seconds between a process starting and Claude writing its record that are still the same run. */
const RECORD_SLACK_MS = 5000;
/** Milliseconds between 1601 (Windows FILETIME) and 1970. */
const FILETIME_EPOCH_MS = 11_644_473_600_000;

/**
 * Whether a session record was written before the process now holding its pid even started, which
 * makes it some earlier process's. Decided only where the process table states a wall-clock start
 * (Windows); elsewhere the record is taken at its word, as before.
 */
export function recordPredates(recordStartedAt: number | undefined, procStarted: string | undefined): boolean {
  if (typeof recordStartedAt !== 'number' || !procStarted || !/^\d{16,}$/.test(procStarted)) {
    return false;
  }
  return recordStartedAt < Number(procStarted) / 10_000 - FILETIME_EPOCH_MS - RECORD_SLACK_MS;
}

// -------------------------------------------------------- antigravity cli --
//
// agy keeps everything under ~/.gemini/antigravity-cli on every platform: a
// SQLite file per conversation in conversations/, the owner's prompts in
// history.jsonl, and one log per start in log/cli-<stamp>.log. The log is
// what ties a terminal to its conversation: its first line names the process
// ("Starting language server process with pid N"), and every message the
// owner sends is logged against the conversation it went to. A terminal
// started as `agy --conversation <id>` says so on its command line.

const UUID_SRC = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';

export function agyHome(home: string = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity-cli');
}

/** The pid a log's head says it belongs to, or 0. */
export function agyLogPid(head: string): number {
  const m = /Starting language server process with pid (\d+)/.exec(head);
  return m ? Number(m[1]) : 0;
}

/**
 * The conversation a log is about: the last one the owner's own message went
 * to, else the last one created, else the last one mentioned at all. A
 * subagent's conversation is created in the same log, but nothing of the
 * owner's is ever sent to it.
 */
export function agyLogConversation(text: string): string | null {
  const patterns = [
    `(?:Forwarding|Sending) user message to conversation ${UUID_SRC}`,
    `Created conversation ${UUID_SRC}`,
    `[Cc]onversation[ =:]+${UUID_SRC}`,
  ];
  for (const src of patterns) {
    let last: string | null = null;
    for (const m of text.matchAll(new RegExp(src, 'gi'))) {
      last = m[1];
    }
    if (last) {
      return last.toLowerCase();
    }
  }
  return null;
}

/** The first or the last `bytes` of a file that agy may still be appending to. */
function readPart(file: string, bytes: number, fromEnd: boolean): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const take = Math.min(bytes, size);
    const buf = Buffer.alloc(take);
    const read = fs.readSync(fd, buf, 0, take, fromEnd ? size - take : 0);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
}

/** A log's head never changes once written, so the pid in it is read once per file. */
const agyHeadCache = new Map<string, number>();

/**
 * The log of the agy running as one of `pids`: the most recently started one
 * whose head names such a pid. Logs are named by their start time, so when a
 * pid has come round again the newest name is the process that is running.
 */
export function findAgyLog(pids: ReadonlySet<number>, logDir: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(logDir).filter((n) => /^cli-.*\.log$/i.test(n));
  } catch {
    return null;
  }
  for (const name of names.sort().reverse()) {
    const file = path.join(logDir, name);
    let pid = agyHeadCache.get(file);
    if (pid === undefined) {
      pid = agyLogPid(readPart(file, 4096, false));
      if (pid) {
        agyHeadCache.set(file, pid);
      }
    }
    if (pid && pids.has(pid)) {
      return file;
    }
  }
  return null;
}

/**
 * The conversation in an agy terminal: the id on its command line, else the
 * one its own log says the owner has been talking to. Nothing for an agy
 * that has not been given a first message yet -- and nothing is guessed.
 */
export function resolveAgySession(
  commandLine: string,
  pids: ReadonlySet<number>,
  logDir: string = path.join(agyHome(), 'log'),
): string | null {
  const stated = new RegExp(`--conversation[= ]+["']?${UUID_SRC}`, 'i').exec(commandLine);
  if (stated) {
    return stated[1].toLowerCase();
  }
  const log = findAgyLog(pids, logDir);
  return log ? agyLogConversation(readPart(log, 1024 * 1024, true)) : null;
}

// ------------------------------------------------------------------ codex --

export interface Rollout {
  file: string;
  sessionId: string;
  cwd: string;
  source: string;
  started: number;
  modified: number;
}

let rolloutCache: { at: number; rows: Rollout[] } | null = null;
const metaCache = new Map<string, Rollout | null>();

/** session_meta never changes once written, so it is parsed once per file. */
export function listRollouts(maxAgeMs = 4000): Rollout[] {
  if (rolloutCache && Date.now() - rolloutCache.at < maxAgeMs) {
    return rolloutCache.rows;
  }
  const root = path.join(os.homedir(), '.codex', 'sessions');
  const rows: Rollout[] = [];
  for (const file of walk(root, 5)) {
    if (!/rollout-.*\.jsonl$/i.test(file)) {
      continue;
    }
    let meta = metaCache.get(file);
    if (meta === undefined) {
      meta = readMeta(file);
      metaCache.set(file, meta);
    }
    if (!meta) {
      continue;
    }
    let modified = meta.modified;
    try {
      modified = fs.statSync(file).mtimeMs;
    } catch {
      /* vanished between the walk and the stat */
    }
    rows.push({ ...meta, modified });
  }
  rolloutCache = { at: Date.now(), rows };
  return rows;
}

export function invalidateRolloutCache(): void {
  rolloutCache = null;
}

/**
 * The first line, however long it is. session_meta carries the whole
 * environment context and routinely runs past 20 KB, so a fixed buffer finds
 * no newline and silently discards every rollout.
 */
function readFirstLine(fd: number, cap = 1024 * 1024): string | null {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < cap) {
    const buf = Buffer.alloc(Math.min(65536, cap - total));
    const read = fs.readSync(fd, buf, 0, buf.length, total);
    if (read <= 0) {
      break;
    }
    chunks.push(buf.subarray(0, read));
    total += read;
    // Concatenate before decoding: a multi-byte character can straddle the
    // boundary between two chunks.
    const text = Buffer.concat(chunks).toString('utf8');
    const nl = text.indexOf('\n');
    if (nl >= 0) {
      return text.slice(0, nl);
    }
  }
  return null;
}

function readMeta(file: string): Rollout | null {
  try {
    // The first line only. These reach tens of megabytes, and session_meta is
    // always the first record.
    const fd = fs.openSync(file, 'r');
    try {
      const line = readFirstLine(fd);
      if (!line) {
        return null;
      }
      const o = JSON.parse(line) as {
        type?: string;
        payload?: { session_id?: string; cwd?: string; source?: unknown; timestamp?: string };
      };
      const p = o.payload;
      if (o.type !== 'session_meta' || !p?.session_id) {
        return null;
      }
      return {
        file,
        sessionId: p.session_id,
        cwd: p.cwd ?? '',
        // `source` is a string for a real session and an object for a subagent
        source: typeof p.source === 'string' ? p.source : '',
        started: p.timestamp ? Date.parse(p.timestamp) : 0,
        modified: 0,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * The matching rule, kept pure so it can be tested without a live process
 * table. `source` must be exactly 'vscode': a subagent records an object
 * there. (Codex 0.16 stamps a plain Windows Terminal tab 'vscode' as well,
 * so a tab in the same folder is not told apart by this any more; the
 * explicit id and the seat a terminal already holds do most of the work.)
 *
 * Returns null rather than guessing. There is no process start time to lean
 * on here (VS Code does not report when a shell started), so the workspace
 * filter plus the claim set is the whole of the disambiguation, and a restore
 * into the agent's own picker beats a restore into the wrong conversation.
 */
export function pickCodexRollout(
  rows: readonly Rollout[],
  cwd: string,
  claimed: ReadonlySet<string> = new Set(),
): string | null {
  const want = normalisePath(cwd);
  if (!want) {
    return null;
  }
  const cand = rows.filter(
    (r) => r.source === 'vscode' && normalisePath(r.cwd) === want && !claimed.has(r.sessionId),
  );
  if (!cand.length) {
    return null;
  }
  return [...cand].sort((a, b) => b.modified - a.modified)[0].sessionId;
}

/**
 * Windows compares paths case-insensitively; Linux does not. Folding case on
 * Linux would let a rollout from ~/src/Api be claimed by a terminal sitting
 * in ~/src/api, which is a different directory there.
 */
export function normalisePath(p: string, foldCase = process.platform === 'win32'): string {
  const trimmed = (p || '').replace(/[\\/]+$/, '');
  return foldCase ? trimmed.toLowerCase() : trimmed;
}

function walk(dir: string, depth: number): string[] {
  if (depth < 0) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...walk(full, depth - 1));
    } else {
      out.push(full);
    }
  }
  return out;
}
