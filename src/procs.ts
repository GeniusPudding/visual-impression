// Which process is running inside a terminal?
//
// VS Code hands out a terminal's shell pid and nothing else, so the agent has
// to be found by walking down from it. All terminals in a window share one
// ptyHost, which is why this cannot be done from outside VS Code at all -- but
// from inside, the shell pid is unambiguous and the walk is short.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export interface Proc {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string;
  /**
   * When the process started, as an opaque token that differs between two
   * processes given the same pid. Undefined where the table does not say
   * (a `ps` without `lstart`), and then a pid has to stand on its own.
   */
  started?: string;
}

let cache: { at: number; procs: Proc[] } | null = null;

const WINDOWS = process.platform === 'win32';

/**
 * One query for the whole table, then the tree is built in memory. Asking
 * per-pid would mean a process start-up per terminal.
 */
export async function listProcesses(maxAgeMs = 4000): Promise<Proc[]> {
  if (cache && Date.now() - cache.at < maxAgeMs) {
    return cache.procs;
  }
  const procs = WINDOWS ? await listWindows() : await listPosix();
  cache = { at: Date.now(), procs };
  return procs;
}

/**
 * `ps` on macOS and Linux. Cheap -- a few milliseconds -- where the Windows
 * side costs over a second, and that second is the PowerShell interpreter
 * starting, not the query.
 */
async function listPosix(): Promise<Proc[]> {
  // Linux: read /proc directly. procps `ps` replaces every byte it cannot
  // print in the current locale with '?', so under a non-UTF-8 locale a
  // command line carrying Chinese -- `claude "請先讀…"` -- came back mangled.
  // /proc/<pid>/cmdline is the argv itself, in the bytes it was given.
  if (process.platform === 'linux') {
    const procs = readProcTable('/proc');
    if (procs.length) {
      return procs;
    }
  }
  // -ww because BSD ps truncates the command line to the terminal width, and
  // the end of that line is exactly what is being read: `codex resume <uuid>`.
  // `lstart` is the only start time BSD ps prints in full; in an English locale and UTC it reads
  // the same on every call, whatever the user's language or a daylight-saving change in between.
  // Not the C locale: there ps writes every non-ASCII byte of a command line as `M-x`.
  // macOS only: a Linux box that fell back from /proc must not see its shells change start token.
  if (process.platform === 'darwin') {
    const dated = parsePs(await run('ps', ['-ax', '-ww', '-o', 'pid=,ppid=,lstart=,args='], { LC_ALL: 'en_US.UTF-8', TZ: 'UTC' }), true);
    if (dated.length) {
      return dated;
    }
  }
  let out = await run('ps', ['-ax', '-ww', '-o', 'pid=,ppid=,args=']);
  if (!out.trim()) {
    // Not every ps accepts a repeated -w. A truncated command line still
    // identifies the agent; only the uuid at the end may be lost.
    out = await run('ps', ['-ax', '-o', 'pid=,ppid=,args=']);
  }
  return parsePs(out);
}

/**
 * The process table from a /proc tree: pid from the directory name, ppid from
 * `stat` (the field after the command name, which is parenthesised and may
 * itself hold spaces or parentheses, so the last ')' is the anchor), the
 * command line from `cmdline` (NUL-separated argv, decoded as UTF-8). Kernel
 * threads have an empty cmdline and are skipped, as `ps` does. A process that
 * exits between the listing and the read is skipped too. The start is
 * `stat`'s starttime (clock ticks since boot) with the boot time from the
 * tree's own `stat` in front, so the same pid after a reboot reads as another
 * process. `root` is a parameter so a fixture tree can stand in for the real
 * one.
 */
export function readProcTable(root: string): Proc[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return [];
  }
  let boot = '';
  try {
    boot = /^btime\s+(\d+)/m.exec(fs.readFileSync(path.join(root, 'stat'), 'utf8'))?.[1] ?? '';
  } catch {
    /* a starttime alone still tells two runs apart, barring a coincidence */
  }
  const procs: Proc[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    try {
      const stat = fs.readFileSync(path.join(root, entry, 'stat'), 'utf8');
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(after[1]);
      const argv = fs
        .readFileSync(path.join(root, entry, 'cmdline'))
        .toString('utf8')
        .split('\0')
        .filter((a) => a.length);
      if (!argv.length || !Number.isFinite(ppid)) {
        continue;
      }
      const commandLine = argv.join(' ');
      // starttime is field 22; `after` begins at field 3.
      const ticks = after[19];
      const started = ticks && /^\d+$/.test(ticks) ? `${boot}+${ticks}` : undefined;
      procs.push({ pid: Number(entry), ppid, name: argv0Name(commandLine), commandLine, started });
    } catch {
      /* gone between the listing and the read */
    }
  }
  return procs;
}

/**
 * Three columns: pid, ppid, and the command line, which holds the spaces.
 *
 * `comm` is deliberately not asked for. On macOS it is the executable's full
 * path, and those contain spaces -- /Applications/Visual Studio
 * Code.app/Contents/MacOS/Electron -- so a four-column split cannot be
 * unambiguously parsed. The name is taken from argv[0] instead.
 *
 * `withStart` is for output that has an `lstart` column (`Wed Dec 16 00:17:01 2026`, read as
 * UTC) between ppid and args; the start is then seconds since the epoch.
 */
export function parsePs(stdout: string, withStart = false): Proc[] {
  const procs: Proc[] = [];
  const row = withStart
    ? /^\s*(\d+)\s+(\d+)\s+\w{3}\s+(\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/
    : /^\s*(\d+)\s+(\d+)\s+()(.*)$/;
  for (const line of stdout.split('\n')) {
    const m = row.exec(line);
    if (!m) {
      continue;
    }
    const at = withStart ? Date.parse(`${m[3]} UTC`) : NaN;
    const commandLine = m[4].trim();
    if (!commandLine) {
      continue; // a kernel thread has no argv
    }
    procs.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      name: argv0Name(commandLine),
      commandLine,
      ...(Number.isNaN(at) ? {} : { started: String(at / 1000) }),
    });
  }
  return procs;
}

function argv0Name(commandLine: string): string {
  const argv0 = commandLine.split(' ')[0];
  const cut = Math.max(argv0.lastIndexOf('/'), argv0.lastIndexOf('\\'));
  return cut >= 0 ? argv0.slice(cut + 1) : argv0;
}

async function listWindows(): Promise<Proc[]> {
  // PowerShell writes stdout in the console code page. On a Big5 (CP950)
  // system a Chinese command line -- `claude "請先讀…"` -- comes out as bytes
  // whose trailing byte can be 0x5C, a backslash, which turns the JSON into
  // an invalid escape and the whole table into nothing. Ask for UTF-8.
  const ps =
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
    'Get-CimInstance Win32_Process | ' +
    'Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n="Started";e={if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() }}} | ' +
    'ConvertTo-Json -Compress -Depth 2';
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
  let rows: Array<Record<string, unknown>> = [];
  try {
    const parsed = JSON.parse(out) as unknown;
    rows = Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [parsed as Record<string, unknown>];
  } catch {
    rows = [];
  }
  return rows
    .filter((r) => r && typeof r.ProcessId === 'number')
    .map((r) => ({
      pid: r.ProcessId as number,
      ppid: typeof r.ParentProcessId === 'number' ? (r.ParentProcessId as number) : 0,
      name: typeof r.Name === 'string' ? (r.Name as string) : '',
      commandLine: typeof r.CommandLine === 'string' ? (r.CommandLine as string) : '',
      started: typeof r.Started === 'number' ? String(r.Started) : undefined,
    }));
}

export function invalidateProcessCache(): void {
  cache = null;
}

/**
 * Whether `child` provably started before `parent`. Windows never clears a parent pid: a process
 * whose parent has died keeps pointing at that number, and when the number is handed to a new
 * shell the orphan reads as that shell's child -- another terminal's agent, in this one. A child
 * cannot be older than its parent, so the two start times settle it wherever both are stated in
 * the same clock (Windows FILETIME; Linux ticks since the same boot).
 */
export function startedBefore(child: Proc, parent: Proc | undefined): boolean {
  const a = child.started;
  const b = parent?.started;
  if (!a || !b) {
    return false;
  }
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    return Number(a) < Number(b);
  }
  const [bootA, ticksA] = a.split('+');
  const [bootB, ticksB] = b.split('+');
  return Boolean(ticksA && ticksB) && bootA === bootB && Number(ticksA) < Number(ticksB);
}

/** Every descendant of `root`, nearest first; never a process older than the parent it names. */
export function descendants(procs: Proc[], root: number): Proc[] {
  const byPid = new Map<number, Proc>();
  const byParent = new Map<number, Proc[]>();
  for (const p of procs) {
    byPid.set(p.pid, p);
    const list = byParent.get(p.ppid);
    if (list) {
      list.push(p);
    } else {
      byParent.set(p.ppid, [p]);
    }
  }
  const out: Proc[] = [];
  const seen = new Set<number>([root]);
  let frontier = byParent.get(root) ?? [];
  // Depth-bounded: a runaway parent/child cycle in the table must not hang the
  // extension host.
  for (let depth = 0; depth < 12 && frontier.length; depth++) {
    const next: Proc[] = [];
    for (const p of frontier) {
      if (seen.has(p.pid) || startedBefore(p, byPid.get(p.ppid))) {
        continue;
      }
      seen.add(p.pid);
      out.push(p);
      next.push(...(byParent.get(p.pid) ?? []));
    }
    frontier = next;
  }
  return out;
}

/** Benign helper processes an idle shell may keep running as a child. */
function isIdleHelper(p: Proc): boolean {
  const name = p.name.toLowerCase();
  return (
    name === 'conhost.exe' ||
    name === 'openconsole.exe' ||
    name === 'gitstatusd' ||
    name.startsWith('gitstatusd-')
  );
}

/**
 * Whether a terminal's shell has no user program running under it right now.
 * Used before reusing an existing terminal during restore so a shell running a
 * training job, editor or monitor is never hijacked.
 */
export function isShellIdle(procs: Proc[], shellPid: number): boolean {
  return descendants(procs, shellPid).every(isIdleHelper);
}

const KNOWN_SHELL = /^(bash|zsh|sh|dash|fish|ksh|tcsh|csh|nu|pwsh|powershell|cmd|wsl|login)(\.exe)?$/i;

/**
 * Whether a recorded shell process is still alive on this machine. When both
 * sides state a start timestamp (Linux /proc and Windows Win32_Process), the
 * pair (pid, started) is exact for any shell; where start time is unavailable
 * (macOS `ps` or legacy records), the process name must still look like a
 * shell so a recycled pid running an unrelated app is not mistaken for it.
 */
export function isShellAlive(procs: Proc[], shellPid: number | null, shellStarted?: string | null): boolean {
  if (shellPid == null || !procs.length) {
    return false;
  }
  const proc = procs.find((p) => p.pid === shellPid);
  if (!proc) {
    return false;
  }
  if (shellStarted && proc.started) {
    return shellStarted === proc.started;
  }
  return KNOWN_SHELL.test(proc.name.replace(/^-/, ''));
}

function run(file: string, args: string[], env?: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    const options = { maxBuffer: 32 * 1024 * 1024, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) };
    execFile(file, args, options, (err, stdout) => {
      resolve(err ? '' : stdout);
    });
  });
}
