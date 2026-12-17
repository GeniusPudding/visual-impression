// Reading the arrangement VS Code stores for itself, without moving focus.
//
// VS Code keeps the terminal tabs of a workspace, panes left to right, under
// `terminal.integrated.layoutInfo` in that workspace's state.vscdb. It names
// each pane by a persistent process id the extension API never hands out, but
// the pty host numbers them in the order it creates them, and a shell starts
// when its pane is created. So the n-th lowest id is the n-th oldest shell:
// ranking both sides seats every terminal with no walk and no focus move.
// Where the clock is too coarse to part two shells (macOS `ps` counts whole
// seconds, and a restore opens several at once) the pid does: macOS and Linux
// hand pids out in rising order.
//
// The file trails the screen by up to about a minute (VS Code flushes its
// storage when idle), which `isSettled` accounts for, and it only exists on
// the machine the window is on -- a remote window has none beside its storage.

import * as fs from 'fs';
import * as path from 'path';

export const LAYOUT_KEY = 'terminal.integrated.layoutInfo';

/** A flush this long after the last terminal opened or closed has that change in it. */
export const SETTLE_MS = 2000;

/** The tabs in a stored `layoutInfo` value, each a list of persistent process ids, or null if it is not one. */
export function parseStoredLayout(raw: string): number[][] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const tabs = (parsed as { tabs?: unknown } | null)?.tabs;
  if (!Array.isArray(tabs)) {
    return null;
  }
  const out: number[][] = [];
  for (const tab of tabs) {
    const panes = (tab as { terminals?: unknown } | null)?.terminals;
    if (!Array.isArray(panes)) {
      return null;
    }
    const ids = panes.map((p) => (p as { terminal?: unknown } | null)?.terminal);
    if (!ids.every((id): id is number => typeof id === 'number' && Number.isInteger(id))) {
      return null;
    }
    if (ids.length) {
      out.push(ids);
    }
  }
  return out;
}

/** A terminal of this window, as the seating needs to see it. */
export interface Seat {
  key: string;
  /** `Proc.started` of its shell. */
  started?: string;
  /** Its shell's pid, which orders two shells started in the same instant. */
  pid?: number;
}

/** A start token as a number that orders two shells, or null where the token does not say. */
function startRank(started: string | undefined): bigint | null {
  if (!started) {
    return null;
  }
  // Windows: a FILETIME. macOS: seconds. Linux: `<boot>+<ticks>`, and every shell of one window shares the boot.
  const m = /^(?:[^+]*\+)?(\d+)$/.exec(started);
  return m ? BigInt(m[1]) : null;
}

/**
 * The stored tabs with each persistent process id replaced by the terminal it
 * is, or null when that cannot be settled: a different number of terminals
 * than the file describes (it is stale), a
 * shell with no start time, or two shells started in the same instant with
 * no pid to tell them apart.
 */
export function seatStoredLayout(tabs: readonly (readonly number[])[], terminals: readonly Seat[]): string[][] | null {
  const ids = tabs.flat();
  if (!ids.length || ids.length !== terminals.length || new Set(ids).size !== ids.length) {
    return null;
  }
  const ranked: { key: string; at: bigint; pid: number }[] = [];
  for (const t of terminals) {
    const at = startRank(t.started);
    if (at === null) {
      return null;
    }
    ranked.push({ key: t.key, at, pid: t.pid ?? -1 });
  }
  ranked.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.pid - b.pid));
  for (let i = 1; i < ranked.length; i++) {
    if (ranked[i].at === ranked[i - 1].at && (ranked[i].pid < 0 || ranked[i].pid === ranked[i - 1].pid)) {
      return null;
    }
  }
  const keyOf = new Map<number, string>();
  [...ids].sort((a, b) => a - b).forEach((id, i) => keyOf.set(id, ranked[i].key));
  return tabs.map((tab) => tab.map((id) => keyOf.get(id) as string));
}

/**
 * Whether a terminal created with these options has a place in the panel, which is all the stored
 * layout describes. An extension can keep a terminal out of sight (`hideFromUser`), and a terminal
 * can live in the editor area; counting either made every window with one look stale.
 */
export function sitsInPanel(opts: { hideFromUser?: boolean; location?: unknown } | undefined): boolean {
  if (opts?.hideFromUser) {
    return false;
  }
  const at = opts?.location;
  // TerminalLocation.Editor is 2; an object with a view column is an editor placement too.
  return !(at === 2 || (typeof at === 'object' && at !== null && 'viewColumn' in at));
}

/** Whether a file written at `writtenMs` already holds a terminal change made at `changedMs`. */
export function isSettled(writtenMs: number, changedMs: number): boolean {
  return writtenMs >= changedMs + SETTLE_MS;
}

/** The workspace's state.vscdb, given the extension's own storage folder inside that workspace's storage. */
export function stateDbBeside(storageDir: string): string {
  return path.join(path.dirname(storageDir), 'state.vscdb');
}

interface SqliteDb {
  prepare(sql: string): { get(...args: unknown[]): unknown };
  close(): void;
}

/**
 * The stored `layoutInfo` value and when the file was written, or null: no
 * such file (a remote window), no entry yet, or a VS Code whose Node has no
 * built-in SQLite (before 22.5), where the pane walk remains the only reading.
 */
export function readStoredLayout(dbFile: string): { raw: string; writtenMs: number } | null {
  let db: SqliteDb | undefined;
  try {
    const writtenMs = fs.statSync(dbFile).mtimeMs;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (file: string, options: { readOnly: boolean }) => SqliteDb;
    };
    db = new DatabaseSync(dbFile, { readOnly: true });
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(LAYOUT_KEY) as { value?: unknown } | undefined;
    return typeof row?.value === 'string' ? { raw: row.value, writtenMs } : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* never opened, or already closed */
    }
  }
}
