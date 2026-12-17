// Visual Impression.
//
// VS Code already restores the shell in a terminal. What it cannot restore is
// the conversation that was running in it, because only the agent knows that
// and only this window knows which terminal was which. So: record the pairing
// while the window is open, and offer it back when the project is reopened.

import * as vscode from 'vscode';
import {
  App,
  TerminalRecord,
  WorkspaceIndex,
  indexPath,
  pruneHistory,
  deleteIndex,
  isWorthRecording,
  migrateLegacyIndex,
  readIndex,
  restorable,
  splitOffer,
  setStateDir,
  layoutOfPlan,
  layoutToken,
  resolveLayoutTabs,
  knownLayoutTokens,
  closeDeadRecords,
  mergeLayout,
  planByLayout,
  Placement,
  TabSizes,
  writeIndex,
  keyForPid,
  findRecord,
  markResumeFailed,
  lastActivity,
  openAtLastClose,
  unannounced,
  adoptAgent,
  ownArrangement,
  resumedSince,
  withoutArrangement,
} from './store';
import { PaneProbe, autoReadVerdict, probeGroups, sameTerminals } from './layout';
import {
  isSettled,
  parseStoredBackground,
  parseStoredLayout,
  readStoredLayout,
  seatWithMemory,
  stateDbBeside,
  type SeatMemory,
} from './stored';
import {
  HandoffRequest,
  PENDING_HANDOFF_KEY,
  PendingHandoff,
  handoffCommand,
  ModeWatch,
  handoffEnv,
  inheritedSessionEnv,
  resumeRefused,
  needsReset,
  parseHandoff,
  resetCommand,
  ShellKind,
  pendingFor,
  resumeCommand,
  sameFolder,
  shellKindOf,
  startupOffer,
} from './handoff';
import { FocusRequest, PENDING_FOCUS_KEY, PendingFocus, focusPending, parseFocus, pickTerminalKey } from './focus';
import { Proc, invalidateProcessCache, isShellAlive, isShellIdle, listProcesses } from './procs';
import { SHELL_READY_TIMEOUT_MS, waitQuiet, whenReady } from './ready';
import { codexThreadName, invalidateRolloutCache, listRollouts, resolveTerminal, settleCodexSessions, liveClaudeSessions } from './resolve';
import type { Resolved } from './resolve';
import { conversationExists, getPreview, oneLine } from './preview';
import { choiceText, noSessionNote, openWhere } from './choice';

/** Terminals this window owns, so a scan can tell them from another window's records. */
const liveKeys = new WeakMap<vscode.Terminal, string>();
const ownedKeys = new Set<string>();
/** Terminals currently executing a command, reported by shell integration. */
const executingTerminals = new WeakSet<vscode.Terminal>();
let timer: NodeJS.Timeout | undefined;
/** VS Code's own state file for this workspace, where the window is on this machine. */
let stateDb: string | undefined;
/** When a terminal of this window last opened or closed: a state file older than that describes other panes. */
let terminalsChangedAt = Date.now();
let scanning = false;
/** Commands seen before the terminal had a record; the next scan attaches them. */
const pendingCommand = new Map<string, { cmd: string; at: string }>();
let status: vscode.StatusBarItem | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const folder = workspaceFolder();
  // The URI handler is registered even with no folder open: a request for a
  // folder this window does not have is parked and the folder opened.
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri: (uri) => void (uri.path === '/focus' ? onFocusUri(context, folder, uri) : onHandoffUri(context, folder, uri)),
    }),
  );
  // A server started from inside a Claude Code session would make every Claude in its terminals
  // a child of that session: no transcript, nothing to restore. New terminals get a clean slate.
  const inherited = inheritedSessionEnv(process.env);
  if (inherited.length) {
    // The collection can replace a variable but not unset one; Claude reads an empty marker as
    // none (checked against 2.1.278: transcript saved, session record written).
    for (const key of inherited) {
      context.environmentVariableCollection.replace(key, '');
    }
    context.environmentVariableCollection.description =
      'Visual Impression: this VS Code server was started from inside a Claude Code session; its marker is kept out of terminals so conversations started here are saved.';
    void vscode.window.showWarningMessage(
      'Visual Impression: this VS Code server was started from inside a Claude Code session, so conversations in its terminals were not being saved and cannot be restored. New terminals are fixed; open terminals have to be reopened.',
    );
  } else {
    context.environmentVariableCollection.clear();
  }
  if (!folder) {
    return; // no folder open: nothing to key an index to
  }

  setStateDir(cfg('stateDirectory', ''));
  migrateLegacyIndex(folder);
  stateDb = context.storageUri && !vscode.env.remoteName ? stateDbBeside(context.storageUri.fsPath) : undefined;
  seatMemory = context.workspaceState;
  // Before anything here writes to the index: when the window before this one went away.
  previousEnd = lastActivity(readIndex(folder));
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('visualImpression.stateDirectory')) {
        setStateDir(cfg('stateDirectory', ''));
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('visualImpression.restoreTerminals', () => restoreTerminals(folder)),
    vscode.commands.registerCommand('visualImpression.showStatus', () => showStatus(folder)),
    vscode.commands.registerCommand('visualImpression.forgetWorkspace', () => forgetWorkspace(folder)),
    vscode.commands.registerCommand('visualImpression.rememberLayoutNow', () => rememberLayout(folder, false)),
    // Reading the arrangement moves focus from pane to pane, so the automatic
    // pass (opt-in) waits until the window has been left alone for a while,
    // and is called off the moment focus comes back.
    vscode.window.onDidChangeWindowState((st) => onWindowState(folder, st.focused)),
    { dispose: () => onWindowState(folder, true) },
    // A hand-off parked for this folder by another window is taken when this
    // one starts, or when it is brought to the front (VS Code focuses the
    // window that already has the folder rather than opening a second one).
    vscode.window.onDidChangeWindowState((st) => st.focused && takePendingHandoff(context, folder)),
    // A focus request that landed in another window is taken by the one that
    // holds the terminal, when it is brought forward.
    vscode.window.onDidChangeWindowState((st) => st.focused && void takePendingFocus(context, folder)),
    // Someone is back at this window: look now for conversations another window opened meanwhile,
    // rather than at the next poll. The event fires for `active` as well as `focused`, which is
    // what catches a window that stayed in front of an empty chair.
    vscode.window.onDidChangeWindowState((st) => st.focused && st.active !== false && scheduleScan(folder, 500)),
    vscode.window.onDidOpenTerminal(() => {
      terminalsChangedAt = Date.now();
      scheduleScan(folder, 2500);
    }),
    vscode.window.onDidCloseTerminal((t) => onClosed(folder, t)),
    vscode.window.onDidChangeActiveTerminal(() => scheduleScan(folder, 1500)),
    vscode.window.onDidStartTerminalShellExecution((e) => {
      executingTerminals.add(e.terminal);
      void onShellExecution(folder, e);
      // The command may be an agent: look again once it has had time to publish its conversation,
      // rather than at the next poll -- a window closed in between would have it down as a shell.
      scheduleScan(folder, 4000);
    }),
    vscode.window.onDidEndTerminalShellExecution((e) => {
      executingTerminals.delete(e.terminal);
      scheduleScan(folder, 1500);
    }),
    { dispose: () => timer && clearTimeout(timer) },
  );

  // A notification is gone in a few seconds, and what it announces is worth
  // finding an hour later. This says the same thing and stays put.
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = 'visualImpression.restoreTerminals';
  context.subscriptions.push(status);

  startPolling(folder, context);
  const handed = takePendingHandoff(context, folder);

  // Wait for reconnected persistent ptys (especially over Remote SSH / Tunnel)
  // to finish arriving, then close only records whose shells are actually gone
  // from this machine before offering to restore. A shell still alive on the
  // host belongs either to another open window or to a terminal still
  // reconnecting, and must not be duplicated.
  void (async () => {
    const remote = Boolean(vscode.env.remoteName);
    await waitQuiet(
      (fire) => vscode.window.onDidOpenTerminal(() => fire()),
      remote ? 1500 : 800,
      remote ? 600 : 400,
      remote ? 5000 : 2500,
    );
    await reconcileStale(folder);
    await offerRestoreOnStartup(folder, handed);
  })();
  scheduleScan(folder, vscode.env.remoteName ? 2500 : 1500);
}

/** When the previous window on this folder went away; what was open then is what gets ticked. */
let previousEnd: number | undefined;
/** Closes waiting to be confirmed as the user's own, by key. */
const userCloseTimers = new Map<string, NodeJS.Timeout>();

export function deactivate(): void {
  // A terminal that closed moments ago closed with the window, not by hand.
  for (const timer of userCloseTimers.values()) {
    clearTimeout(timer);
  }
  userCloseTimers.clear();
  const folder = workspaceFolder();
  if (!folder || !ownedKeys.size) {
    return;
  }
  // Best effort: VS Code gives deactivate a short, unenforced window, so this
  // does one synchronous pass and no process lookups. Only close terminals
  // this window owned, never another open window's or `source: 'hub'` ones.
  const ix = readIndex(folder);
  const now = new Date().toISOString();
  let touched = false;
  for (const t of ix.terminals) {
    if (!t.closedAt && t.source !== 'hub' && ownedKeys.has(t.key)) {
      t.closedAt = now;
      touched = true;
    }
  }
  if (touched) {
    writeIndex(ix);
  }
}

function workspaceFolder(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// -------------------------------------------------------------- hand-off ----
//
// vscode://geniuspudding.visual-impression/handoff?cwd=…&agent=claude|codex
//   [&task=T-…][&project=…][&session=…][&resume=1][&prompt=…][&title=…]
//
// Opens a terminal in that folder and starts the agent. The URI names an
// agent, ids and a prompt; the command line is built here (see handoff.ts), so
// the link cannot run anything else.

async function onHandoffUri(context: vscode.ExtensionContext, folder: string | undefined, uri: vscode.Uri): Promise<void> {
  if (uri.path !== '/handoff') {
    return;
  }
  const req = parseHandoff(uri.query);
  if (!req) {
    void vscode.window.showWarningMessage('Visual Impression: that hand-off link is not well-formed, so nothing was opened.');
    return;
  }
  if (sameFolder(folder, req.cwd)) {
    openHandoffTerminal(req);
    return;
  }
  // Another folder: park the request where every window can read it, and
  // open the folder. The window that has it (new, or the existing one VS Code
  // brings forward) picks the request up.
  const pending: PendingHandoff = { ...req, at: Date.now() };
  await context.globalState.update(PENDING_HANDOFF_KEY, pending);
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(req.cwd), { forceNewWindow: true });
}

// ------------------------------------------------------------------ focus ----

/**
 * Show the terminal a `/focus` link names, if it is in this window. Otherwise
 * the request is parked for a few seconds for the window that has it, and
 * when the link names a folder, that folder's window is brought forward.
 */
async function onFocusUri(context: vscode.ExtensionContext, folder: string | undefined, uri: vscode.Uri): Promise<void> {
  const req = parseFocus(uri.query);
  if (!req) {
    return; // a link that names nothing is ignored, not announced: it was not the owner's doing
  }
  if (folder && (await focusTerminal(folder, req))) {
    return;
  }
  const pending: PendingFocus = { ...req, at: Date.now() };
  await context.globalState.update(PENDING_FOCUS_KEY, pending);
  if (req.cwd && !sameFolder(folder, req.cwd)) {
    // VS Code brings forward the window that already has the folder rather than opening a second one.
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(req.cwd), { forceNewWindow: true });
  }
}

async function takePendingFocus(context: vscode.ExtensionContext, folder: string): Promise<void> {
  const req = focusPending(context.globalState.get<PendingFocus>(PENDING_FOCUS_KEY), folder);
  if (!req) {
    return;
  }
  if (await focusTerminal(folder, req)) {
    await context.globalState.update(PENDING_FOCUS_KEY, undefined);
  }
}

/** The terminal the request means, shown and focused; false when this window has no such terminal. */
async function focusTerminal(folder: string, req: FocusRequest): Promise<boolean> {
  const byKey = new Map<string, vscode.Terminal>();
  for (const t of vscode.window.terminals) {
    const known = liveKeys.get(t);
    if (known) {
      byKey.set(known, t);
      continue;
    }
    const pid = await pidOf(t);
    if (pid !== null) {
      byKey.set(keyFor(t, pid), t);
    }
  }
  const key = pickTerminalKey(readIndex(folder).terminals, new Set(byKey.keys()), req);
  let term = key ? byKey.get(key) : undefined;
  if (!term && req.name) {
    // A terminal the index never met (opened a moment ago) still answers to its name, when it is the only one.
    const named = vscode.window.terminals.filter((t) => t.name === req.name);
    term = named.length === 1 ? named[0] : undefined;
  }
  if (!term) {
    return false;
  }
  term.show(false);
  return true;
}

/** A hand-off this window started: its conversation and the terminal it runs in. */
interface Handed {
  session?: string;
  term: vscode.Terminal;
}

function takePendingHandoff(context: vscode.ExtensionContext, folder: string): Handed | undefined {
  const req = pendingFor(context.globalState.get<PendingHandoff>(PENDING_HANDOFF_KEY), folder);
  if (!req) {
    return undefined;
  }
  void context.globalState.update(PENDING_HANDOFF_KEY, undefined);
  return { session: req.session, term: openHandoffTerminal(req) };
}

/** The Claude conversations in use on this machine right now, leftovers of dead windows aside. */
function claudesIn(ix: WorkspaceIndex, procs: Proc[]): Set<string> {
  return liveClaudeSessions(procs, undefined, (session, pid, startedAt) => resumedSince(ix, session, pid, startedAt));
}

function busyOf(handed?: Handed): Set<string> {
  return new Set(handed?.session ? [handed.session] : []);
}

function openHandoffTerminal(req: HandoffRequest): vscode.Terminal {
  const env = handoffEnv(req);
  const term = vscode.window.createTerminal({
    name: req.title ?? (req.agent === 'claude' ? 'Claude Code' : req.agent === 'antigravity' ? 'Antigravity' : 'Codex'),
    cwd: req.cwd,
    ...(Object.keys(env).length ? { env } : {}),
  });
  term.show(true);
  // Created without a shellPath, so the terminal runs the default profile, which is what env.shell names.
  const shell = shellKindOf(vscode.env.shell);
  typeAgentLine(term, (inlineReset) => handoffCommand(req, shell, inlineReset), shell);
  return term;
}

/**
 * Type into a terminal once its shell is ready. Text sent while PowerShell is
 * still starting loses its first byte (`laude --resume`), so this waits for
 * the shell-integration report, or SHELL_READY_TIMEOUT_MS for a shell that
 * never sends one.
 */
function typeInto(term: vscode.Terminal, text: string, execute: boolean): void {
  const ready = whenReady(
    Boolean(term.shellIntegration),
    (fire) => vscode.window.onDidChangeTerminalShellIntegration((e) => e.terminal === term && fire()),
    SHELL_READY_TIMEOUT_MS,
  );
  void ready.then(() => {
    if (!term.exitStatus) {
      term.sendText(text, execute);
    }
  });
}

/**
 * Type the line that starts an agent. With shell integration the line is the agent's alone and
 * the terminal reset is typed only after an agent that left the terminal in a broken mode (a crash,
 * a kill), which reading its output tells; without it the reset rides on the line, since nobody will hear the exit.
 */
function typeAgentLine(
  term: vscode.Terminal,
  build: (inlineReset: boolean) => string,
  shell: ShellKind,
  onRefused?: () => void,
): void {
  const ready = whenReady(
    Boolean(term.shellIntegration),
    (fire) => vscode.window.onDidChangeTerminalShellIntegration((e) => e.terminal === term && fire()),
    SHELL_READY_TIMEOUT_MS,
  );
  void ready.then(() => {
    if (term.exitStatus) {
      return;
    }
    const inlineReset = !term.shellIntegration;
    term.sendText(build(inlineReset), true);
    if (!inlineReset) {
      resetAfterExit(term, shell, onRefused);
    }
  });
}

/** How long the end of a command waits for the last of its output to be read. */
const OUTPUT_DRAIN_MS = 500;

/**
 * Once the first command in the terminal (the agent's) ends, type the reset if the agent left the
 * terminal in a mode a shell cannot live with. Its output is read as it runs to know that; an exit
 * code alone cannot tell a crashed full-screen agent from one that printed an error and left.
 */
function resetAfterExit(term: vscode.Terminal, shell: ShellKind, onRefused?: () => void): void {
  const subs: vscode.Disposable[] = [];
  const done = (): void => subs.forEach((s) => s.dispose());
  let watch: ModeWatch | undefined;
  let reading: Promise<void> = Promise.resolve();
  let head = ''; // the first of what the agent printed: a refusal to resume comes at once
  subs.push(
    vscode.window.onDidStartTerminalShellExecution((e) => {
      if (e.terminal !== term || watch) {
        return;
      }
      const w = (watch = new ModeWatch());
      reading = (async () => {
        try {
          for await (const data of e.execution.read()) {
            w.feed(data);
            if (head.length < 8192) {
              head += data;
            }
          }
        } catch {
          // a stream that breaks leaves what was seen so far
        }
      })();
    }),
    vscode.window.onDidEndTerminalShellExecution((e) => {
      if (e.terminal !== term) {
        return;
      }
      done();
      void Promise.race([reading, new Promise((r) => setTimeout(r, OUTPUT_DRAIN_MS))]).then(() => {
        if (e.exitCode !== 0 && resumeRefused(head)) {
          onRefused?.();
        }
        if (needsReset(e.exitCode, watch?.left) && !term.exitStatus) {
          term.sendText(resetCommand(shell), true);
        }
      });
    }),
    vscode.window.onDidCloseTerminal((t) => t === term && done()),
  );
}

function cfg<T>(key: string, fallback: T): T {
  return vscode.workspace.getConfiguration('visualImpression').get<T>(key) ?? fallback;
}

// ------------------------------------------------------------- recording ----

function startPolling(folder: string, context: vscode.ExtensionContext): void {
  const seconds = Math.max(10, cfg('scanIntervalSeconds', 45));
  const handle = setInterval(() => void scan(folder), seconds * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(handle) });
}

/**
 * An agent is usually typed into a terminal a second or two after it opens, so
 * events schedule a delayed scan rather than scanning immediately.
 */
function scheduleScan(folder: string, delayMs: number): void {
  if (timer) {
    clearTimeout(timer);
  }
  timer = setTimeout(() => void scan(folder), delayMs);
}

async function scan(folder: string): Promise<void> {
  if (scanning) {
    return;
  }
  scanning = true;
  try {
    invalidateProcessCache();
    invalidateRolloutCache();
    // No process table, no scan. A failed listing (PowerShell slow or refused on a busy host)
    // reads as "nothing runs anywhere": every agent terminal would go down as a plain shell and
    // every other window's record as dead.
    if (!(await listProcesses()).length) {
      return;
    }

    // Async inspection first; the index is read and written synchronously
    // afterwards with no `await` in between so concurrent writers (layout
    // saves, shell executions, external hub updates) are never clobbered.
    const snapshot: {
      term: vscode.Terminal;
      pid: number;
      key: string;
      cwd: string;
      order: number;
      r: Resolved;
      started: string | undefined;
    }[] = [];
    const seen = new Set<string>();
    const terminals = vscode.window.terminals;
    for (let idx = 0; idx < terminals.length; idx++) {
      const term = terminals[idx];
      const pid = await pidOf(term);
      if (pid === null) {
        continue;
      }
      const key = keyFor(term, pid);
      liveKeys.set(term, key);
      ownedKeys.add(key);
      seen.add(key);
      const cwd = cwdOf(term) ?? folder;
      const r = await resolveTerminal(pid, cwd);
      const started = (await listProcesses()).find((p) => p.pid === pid)?.started;
      snapshot.push({ term, pid, key, cwd, order: idx, r, started });
    }
    const procs = await listProcesses();
    const rollouts = listRollouts();
    const storedTabs = snapshot.length === terminals.length ? storedLayoutNow(snapshot) : null;
    noteStoredReading(
      storedTabs
        ? `read ${JSON.stringify(storedTabs.map((t) => t.length))}`
        : `skipped (${storedSkip}); terminals: ${snapshot
            .map((s) => {
              const o = s.term.creationOptions as vscode.TerminalOptions & { pty?: unknown };
              return `${s.term.name}#${s.pid}${o?.hideFromUser ? ' hidden' : ''}${o?.pty ? ' pty' : ''}${
                o?.location === undefined ? '' : ` at ${typeof o.location === 'object' ? Object.keys(o.location).join('+') : o.location}`
              }${s.started ? '' : ' no-start'}`;
            })
            .join(', ')}${snapshot.length === terminals.length ? '' : `; ${terminals.length - snapshot.length} with no pid`}`,
    );

    // Synchronous read-modify-write commit.
    const ix = readIndex(folder);
    const now = new Date().toISOString();
    const nowMs = Date.now();
    const live = snapshot.map((x) => ({
      ...x,
      rec: findRecord(ix, x.key, x.pid, nowMs, x.started),
    }));

    // Codex terminals are seated all at once: the ones that name their
    // conversation first, then the ones still running the codex they were
    // recorded with, and only then the rest by folder (see settleCodexSessions).
    const seats = settleCodexSessions(
      live
        .filter((x) => x.r.app === 'codex')
        .map((x) => ({
          key: x.key,
          cwd: x.cwd,
          explicit: x.r.explicit ? x.r.session : null,
          // Only a codex record's id: a terminal that ran another agent before still carries that one's.
          sticky:
            x.rec?.app === 'codex' && x.rec.session && x.rec.agentPid != null && x.rec.agentPid === x.r.agentPid
              ? x.rec.session
              : null,
        })),
      rollouts,
    );

    for (const x of live) {
      const { term, pid, key, cwd, order, r, started } = x;
      if (r.app === 'codex') {
        r.session = seats.get(key) ?? null;
        r.title = codexThreadName(r.session);
      }
      let rec = x.rec;
      if (!rec) {
        rec = {
          key,
          name: term.name,
          cwd,
          shellPid: pid,
          app: r.app,
          session: r.session,
          title: r.title,
          openedAt: now,
          lastSeen: now,
          closedAt: null,
          lastCommand: null,
          lastCommandAt: null,
          shellStarted: started ?? null,
          order,
        };
        ix.terminals.push(rec);
      }
      if (started) {
        rec.shellStarted = started;
      }
      rec.name = term.name;
      rec.cwd = cwd;
      rec.shellPid = pid;
      rec.order = order;
      rec.window = windowKind();
      rec.lastSeen = now;
      rec.closedAt = null;
      delete rec.closedByUser;
      adoptAgent(rec, r.app);
      if (r.session) {
        rec.session = r.session;
        rec.resumeFailedAt = null; // it is running: whatever refused it before no longer does
      }
      if (r.title) {
        rec.title = r.title;
      }
      rec.agentPid = r.agentPid;
      const pend = pendingCommand.get(key);
      if (pend) {
        rec.lastCommand = pend.cmd;
        rec.lastCommandAt = pend.at;
        pendingCommand.delete(key);
      }
    }

    // Upgrade any raw pid keys in the remembered layout to stable `s:<session>`
    // tokens once those terminals have learned their conversation ids.
    if (ix.layout?.tabs.length) {
      ix.layout.tabs = resolveLayoutTabs(ix.layout.tabs, ix.terminals);
    }
    if (storedTabs) {
      const read = resolveLayoutTabs(storedTabs, ix.terminals);
      const known = knownLayoutTokens(ix.terminals);
      ix.layout = { tabs: mergeLayout(read, ix.layout?.tabs ?? [], known), at: now };
    }

    // Close records no longer on screen -- except records another tool owns
    // (`source: 'hub'`) or shells still alive in another open window.
    closeDeadRecords(
      ix,
      seen,
      (t) => procs.length > 0 && isShellAlive(procs, t.shellPid, t.shellStarted),
      ownedKeys,
      now,
    );
    for (const k of [...ownedKeys]) {
      if (!seen.has(k)) {
        ownedKeys.delete(k);
      }
    }

    pruneHistory(ix, cfg('historyDays', 14));
    writeIndex(ix);
    showCount(ix, seen, procs);
  } catch {
    /* recording is best effort; never surface an error for it */
  } finally {
    scanning = false;
  }
}

/**
 * The arrangement as VS Code itself last stored it, seated on this window's terminals -- or null
 * when the file is missing, older than the last terminal to open or close, or cannot be matched
 * to them (see stored.ts). No focus moves, so every scan may ask.
 */
function storedLayoutNow(open: readonly { key: string; started: string | undefined; pid: number }[]): string[][] | null {
  if (!stateDb || cfg<string>('rememberLayout', 'manual') === 'off') {
    storedSkip = stateDb ? 'rememberLayout is off' : 'no state file for this window';
    return null;
  }
  const stored = readStoredLayout(stateDb);
  if (!stored) {
    storedSkip = 'state file unreadable or without a layout';
    return null;
  }
  if (!isSettled(stored.writtenMs, terminalsChangedAt)) {
    storedSkip = 'state file older than the last terminal change';
    return null;
  }
  const tabs = parseStoredLayout(stored.raw);
  const seated = tabs && seatWithMemory(tabs, open, seatMemory?.get<SeatMemory>(SEAT_MEMORY), parseStoredBackground(stored.raw));
  storedSkip = seated ? '' : `stored ${JSON.stringify(tabs)} does not seat ${open.length} terminals`;
  if (seated && JSON.stringify(seated.memory) !== JSON.stringify(seatMemory?.get<SeatMemory>(SEAT_MEMORY))) {
    void seatMemory?.update(SEAT_MEMORY, seated.memory);
  }
  return seated ? seated.tabs : null;
}

const SEAT_MEMORY = 'storedSeats';
let seatMemory: vscode.Memento | undefined;

let storedSkip = 'not every terminal has a pid yet';
let storedNote = '';
let diag: vscode.OutputChannel | undefined;

/** One line in the "Visual Impression" output whenever the outcome of the stored-layout reading changes. */
function noteStoredReading(note: string): void {
  if (note === storedNote) {
    return;
  }
  storedNote = note;
  diag ??= vscode.window.createOutputChannel('Visual Impression');
  diag.appendLine(`${new Date().toISOString()} stored layout: ${note}`);
}

/**
 * What a plain terminal was last doing. VS Code revives a shell with its
 * directory but not with the thing that was running in it, and over SSH not
 * even the directory survives a server restart -- the command is then the
 * only part of the terminal left worth bringing back.
 */
async function onShellExecution(
  folder: string,
  e: vscode.TerminalShellExecutionStartEvent,
): Promise<void> {
  const line = e.execution.commandLine;
  // Low confidence means VS Code read it off the screen without markers from
  // the shell integration script, so it may not be a command at all.
  if (line.confidence === vscode.TerminalShellExecutionCommandLineConfidence.Low) {
    return;
  }
  if (!isWorthRecording(line.value)) {
    return;
  }
  const pid = await pidOf(e.terminal);
  if (pid === null) {
    return;
  }
  const key = liveKeys.get(e.terminal) ?? keyFor(e.terminal, pid);
  const entry = { cmd: line.value.trim(), at: new Date().toISOString() };
  const ix = readIndex(folder);
  const rec = ix.terminals.find((t) => t.key === key);
  if (!rec) {
    pendingCommand.set(key, entry); // the scan has not reached this terminal yet
    return;
  }
  rec.lastCommand = entry.cmd;
  rec.lastCommandAt = entry.at;
  writeIndex(ix);
}

/**
 * The count of conversations this project could bring back, in the status
 * bar. Hidden when there are none, so it is never decoration.
 */
function showCount(ix: WorkspaceIndex, openKeys: ReadonlySet<string>, procs: Proc[]): void {
  if (!status) {
    return;
  }
  const shown = splitOffer(
    restorable(ix, openKeys, claudesIn(ix, procs), shellAliveIn(procs), openElsewhereIn(procs)),
  ).shown;
  void announceElsewhere(ix.folder, shown);
  const n = shown.filter(wouldTick).length;
  if (!n) {
    status.hide();
    return;
  }
  status.text = `$(history) ${n}`;
  status.tooltip = `Visual Impression: ${n} conversation${n === 1 ? '' : 's'} can be brought back. Click to pick.`;
  status.show();
}

/** Layout tokens of the conversations in other windows this window has already put in front of the user. */
const toldElsewhere = new Set<string>();
/** Until the startup offer has looked, everything open elsewhere is its to announce. */
let startupLooked = false;

function noteTold(rows: readonly TerminalRecord[]): void {
  for (const t of rows) {
    if (!t.closedAt) {
      toldElsewhere.add(layoutToken(t));
    }
  }
}

/**
 * A window that stays open is never asked at startup again, so a conversation started over a
 * tunnel would sit behind a number in the status bar when its owner sits back down at this
 * machine. Each one is announced once, and only while someone is here to read it: a notification
 * shown to an empty chair has gone by the time they are back.
 */
async function announceElsewhere(folder: string, shown: readonly TerminalRecord[]): Promise<void> {
  if (!startupLooked || !cfg('promptOnStartup', true)) {
    return;
  }
  const fresh = unannounced(shown.filter(wouldTick), toldElsewhere);
  const state = vscode.window.state;
  if (!fresh.length || !state.focused || state.active === false) {
    return;
  }
  noteTold(fresh);
  const kinds = new Set(fresh.map((t) => t.window ?? ''));
  const where = kinds.size === 1 ? openWhere(fresh[0].window) : openWhere(undefined);
  const pick = await vscode.window.showInformationMessage(
    `Visual Impression: ${fresh.length} conversation${fresh.length === 1 ? '' : 's'} started elsewhere, ${where}. ` +
      'Bringing one here opens it a second time -- use one side at a time.',
    'Restore…',
    'Not now',
  );
  if (pick === 'Restore…') {
    await restoreTerminals(folder);
  }
}

function onClosed(folder: string, term: vscode.Terminal): void {
  executingTerminals.delete(term);
  terminalsChangedAt = Date.now();
  const key = liveKeys.get(term);
  if (!key) {
    return;
  }
  ownedKeys.delete(key);
  const ix = readIndex(folder);
  const rec = ix.terminals.find((t) => t.key === key);
  if (rec && !rec.closedAt) {
    rec.closedAt = new Date().toISOString();
    writeIndex(ix);
    scheduleScan(folder, 1000); // the count in the status bar has just changed
    // A window going down closes its terminals too, and that is not the user putting this one
    // away. Only a close the window outlives is: wait, and let deactivate call it off.
    userCloseTimers.set(
      key,
      setTimeout(() => {
        userCloseTimers.delete(key);
        const later = readIndex(folder);
        const closed = later.terminals.find((t) => t.key === key);
        if (closed?.closedAt) {
          closed.closedByUser = true;
          writeIndex(later);
          scheduleScan(folder, 500);
        }
      }, 3000),
    );
  }
}

/**
 * Close stale open records left behind by a previous window that exited or
 * crashed, without touching shells that are still alive on this host (another
 * open window, or a persistent remote terminal still reconnecting).
 */
async function reconcileStale(folder: string): Promise<void> {
  const [openKeys, procs] = await Promise.all([openKeysNow(), listProcesses()]);
  const ix = readIndex(folder);
  const touched = closeDeadRecords(
    ix,
    openKeys,
    (t) => procs.length > 0 && isShellAlive(procs, t.shellPid, t.shellStarted),
  );
  if (touched) {
    writeIndex(ix);
  }
}

async function pidOf(term: vscode.Terminal): Promise<number | null> {
  try {
    const pid = await term.processId;
    return typeof pid === 'number' ? pid : null;
  } catch {
    return null;
  }
}

function cwdOf(term: vscode.Terminal): string | undefined {
  const opts = term.creationOptions as vscode.TerminalOptions;
  const cwd = opts?.cwd;
  if (!cwd) {
    return undefined;
  }
  return typeof cwd === 'string' ? cwd : cwd.fsPath;
}

/**
 * Keyed on pid, not name: two terminals are routinely both called "powershell",
 * and a name can be changed at any time. The pid is unique for the window's
 * lifetime, which is exactly how long a record needs to stay matched -- and
 * on nothing else, see keyForPid.
 */
function keyFor(_term: vscode.Terminal, pid: number): string {
  return keyForPid(pid);
}

// --------------------------------------------------------------- restore ----

interface Choice extends vscode.QuickPickItem {
  /** Absent on the one row that is not a terminal: the request to list older conversations too. */
  rec?: TerminalRecord;
}

/** This window's kind, as written on the records it scans: see `TerminalRecord.window`. */
function windowKind(): string {
  return vscode.env.remoteName || 'local';
}

/**
 * The keys of the terminals on screen right now. A terminal the current scan
 * has not reached yet is keyed directly from its pid, so this is usable before
 * the first scan and costs nothing: `processId` is already known to VS Code.
 */
async function openKeysNow(): Promise<Set<string>> {
  const keys = new Set<string>();
  for (const t of vscode.window.terminals) {
    const known = liveKeys.get(t);
    if (known) {
      keys.add(known);
      continue;
    }
    const pid = await pidOf(t);
    if (pid !== null) {
      keys.add(keyFor(t, pid));
    }
  }
  return keys;
}

/**
 * Whether a record's shell is provably still running: the same pid started at the same moment.
 * Only where both sides state a start time -- a pid alone comes round again, and would hide a
 * conversation behind a stranger.
 */
function shellAliveIn(procs: Proc[]): (t: TerminalRecord) => boolean {
  return (t) => Boolean(t.shellStarted) && procs.some((p) => p.pid === t.shellPid && p.started === t.shellStarted);
}

/**
 * Whether a record still marked open is a terminal of another window that is open right now: its
 * shell is provably running, and that window's own scan wrote to the record within the last few
 * polls. The second half is what tells it from a terminal of a window that was cut off -- that
 * shell lives on too, but nobody is watching it, and it is about to reconnect into this window.
 */
function openElsewhereIn(procs: Proc[]): (t: TerminalRecord) => boolean {
  // Aliveness here is the pid being a shell at all, not the exact start time `shellAliveIn` asks
  // for: a window still running a build from before start times were recorded writes none, and
  // the freshness of its own writes already rules out a pid that merely came round again.
  const alive = (t: TerminalRecord): boolean => isShellAlive(procs, t.shellPid, t.shellStarted);
  const freshMs = Math.max(10, cfg('scanIntervalSeconds', 45)) * 2000 + 30_000;
  const now = Date.now();
  return (t) => alive(t) && now - Date.parse(t.lastSeen) <= freshMs;
}

/**
 * What can be brought back right now: every conversation open in another window on this folder
 * (the desktop's, seen from a tunnel), then the closed records -- minus those whose conversation
 * is in fact running in a terminal of this window, in one still reconnecting, or outside VS Code.
 */
async function offerable(folder: string, handed?: Handed): Promise<TerminalRecord[]> {
  invalidateProcessCache();
  const [openKeys, procs] = await Promise.all([openKeysNow(), listProcesses()]);
  const ix = readIndex(folder);
  return restorable(
    ix,
    openKeys,
    claudesIn(ix, procs),
    shellAliveIn(procs),
    openElsewhereIn(procs),
    busyOf(handed),
  );
}

async function restoreTerminals(folder: string, handed?: Handed): Promise<void> {
  const candidates = await offerable(folder, handed);
  noteTold(candidates);

  if (!candidates.length) {
    void vscode.window.showInformationMessage('Visual Impression: nothing recorded to bring back for this project yet.');
    return;
  }

  const previews = cfg('showPreviews', true);
  const itemFor = (rec: TerminalRecord, kept?: ReadonlySet<string>): Choice => {
    const p = previews && rec.session ? getPreview(rec.app, rec.session, rec.cwd) : null;
    // Conversations are pre-checked so that Enter alone brings the project
    // back; plain shells and conversations whose log is gone are not.
    const text = choiceText(rec, p, previews);
    return {
      rec,
      label: `$(${iconFor(rec.app)}) ${text.title}`,
      description: [
        rec.app,
        rec.origin,
        rec.closedAt ? ago(rec.closedAt) : openWhere(rec.window),
        rec.closedByUser ? 'closed by hand' : '',
      ]
        .filter(Boolean)
        .join('  ·  '),
      detail: text.detail,
      // Ticked: what was open when the window last went away. Older conversations stay listed.
      // Once the list has been widened, the ticks are the ones already made, nothing more.
      picked: kept ? kept.has(rec.key) : text.picked && openAtLastClose(rec, previousEnd),
    };
  };

  // While another window has conversations open, they are the list; the closed history waits
  // behind one last row. Ticking that row and pressing Enter shows the list again with everything
  // in it and the ticks kept.
  let { shown, older } = splitOffer(candidates);
  let kept: Set<string> | undefined;
  let picked: Choice[] | undefined;
  for (;;) {
    const items: Choice[] = shown.map((rec) => itemFor(rec, kept));
    if (older.length) {
      items.push(
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        {
          label: `$(history) Show ${older.length} older conversation${older.length === 1 ? '' : 's'} too…`,
          description: 'closed earlier',
          detail: 'Tick this row and press Enter to list them as well',
          picked: false,
        },
      );
    }
    picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      title: 'Restore terminals',
      placeHolder: older.length
        ? 'Open in another window now. Enter brings the ticked ones here'
        : 'Ticked: open in another window now, or open when this window last closed. Older ones are listed unticked',
      matchOnDetail: true,
    });
    if (!picked?.some((c) => !c.rec)) {
      break;
    }
    kept = new Set(picked.flatMap((c) => (c.rec ? [c.rec.key] : [])));
    shown = candidates;
    older = [];
  }
  const chosen = (picked ?? []).flatMap((c) => (c.rec ? [c.rec] : []));
  if (!chosen.length) {
    return;
  }
  // The hand-off's terminal can still read as a bare shell while its agent
  // starts, and typing a second agent line into it would garble both.
  const spare = (await spareTerminals(folder)).filter((t) => t !== handed?.term);
  // The arrangement read off the screen before this project last closed, if
  // there is one: it decides which conversations share a tab, and in what
  // order. Resolved to stable `s:<session>` tokens so a reused or restarted
  // shell still matches its remembered tab. Without it they are grouped by
  // the setting instead.
  const ixNow = readIndex(folder);
  const tabs = resolveLayoutTabs(ixNow.layout?.tabs ?? [], ixNow.terminals);
  const { order, plan } = planByLayout(
    chosen.map((rec) => layoutToken(rec)),
    tabs,
    spare.length,
    cfg<TabSizes>('restoreTerminalsPerTab', 3),
  );
  // Every terminal below is created in this one tick, deliberately. A split
  // only lands in its parent's tab while that parent is still pending: the
  // extension host sends the parent's internal id, and the main thread looks
  // it up in a map keyed by the id the terminal was created with, which is
  // replaced by the instance id the moment the terminal opens. After that the
  // lookup misses and VS Code quietly opens a tab of its own instead. An
  // await anywhere in this loop would therefore undo the arrangement, in
  // silence. integration/layout.spec.js pins it.
  const opened: vscode.Terminal[] = [];
  const orderedRecs: TerminalRecord[] = [];
  order.forEach((pick, i) => {
    const where = plan[i];
    const rec = chosen[pick];
    orderedRecs[i] = rec;
    opened[i] = openFor(
      folder,
      rec,
      where.kind === 'reuse' ? spare.shift() : undefined,
      where.kind === 'split' ? opened[where.parent] : undefined,
    );
  });
  void recordBuiltLayout(folder, opened, orderedRecs, plan);
  // Said before the built arrangement is written down as the remembered one, which it is next.
  const loose = withoutArrangement(chosen, tabs);
  if (loose.length >= 2 && plan.some((w) => w.kind !== 'reuse') && cfg<string>('rememberLayout', 'manual') !== 'off') {
    const there = loose.some((t) => !t.closedAt);
    void vscode.window.showInformationMessage(
      `Visual Impression: no arrangement was remembered for ${loose.length === chosen.length ? 'these' : `${loose.length} of these`}, ` +
        'so they were grouped by the restoreTerminalsPerTab setting. To keep their tabs and splits next time, run ' +
        `"Visual Impression: Remember the terminal layout" in ${there ? 'the window that has them open' : 'this window once they are arranged'}.`,
    );
  }
  scheduleScan(folder, 4000);
}

/**
 * The arrangement just built is known without looking at the screen, so it
 * is written down as the reading -- the one way a project keeps its layout
 * across the next reopen without anyone walking the panes. Conversations are
 * stored by `s:<session>` so the layout survives pid changes across reopens.
 */
async function recordBuiltLayout(
  folder: string,
  opened: vscode.Terminal[],
  recs: TerminalRecord[],
  plan: Placement[],
): Promise<void> {
  const tokens: (string | undefined)[] = [];
  for (let i = 0; i < opened.length; i++) {
    if (recs[i].session) {
      tokens[i] = layoutToken(recs[i]);
      continue;
    }
    const pid = await pidOf(opened[i]);
    tokens[i] = pid === null ? undefined : (liveKeys.get(opened[i]) ?? keyFor(opened[i], pid));
  }
  // `recs` are as they were offered: still open elsewhere means closedAt was null then.
  const built = layoutOfPlan(ownArrangement(tokens, recs), plan);
  if (!built.length) {
    return;
  }
  const ix = readIndex(folder);
  const oldTabs = resolveLayoutTabs(ix.layout?.tabs ?? [], ix.terminals);
  const known = knownLayoutTokens(ix.terminals);
  for (const t of tokens) {
    if (t) {
      known.add(t);
    }
  }
  ix.layout = { tabs: mergeLayout(built, oldTabs, known), at: new Date().toISOString() };
  writeIndex(ix);
}

/**
 * Idle terminals VS Code revived by itself: plain shells in this project with
 * neither an agent nor any foreground user command running inside them. These
 * are the ones sitting in the original split layout, so resuming into them
 * keeps the arrangement instead of adding another tab beside it.
 */
async function spareTerminals(folder: string): Promise<vscode.Terminal[]> {
  if (!cfg('reuseRevivedTerminals', true)) {
    return [];
  }
  invalidateProcessCache();
  const procs = await listProcesses();
  if (!procs.length) {
    return []; // nothing can be called idle without a process table; open new terminals instead
  }
  const out: vscode.Terminal[] = [];
  for (const t of vscode.window.terminals) {
    if (t.exitStatus || executingTerminals.has(t)) {
      continue;
    }
    const pid = await pidOf(t);
    if (pid === null) {
      continue;
    }
    const r = await resolveTerminal(pid, cwdOf(t) ?? folder);
    if (r.app === 'shell' && isShellIdle(procs, pid)) {
      out.push(t);
    }
  }
  return out;
}

/**
 * `splitOf` puts the new terminal in the same tab as an earlier restored one,
 * which is the only layout control the API offers: a terminal can be created
 * beside a given parent, but no terminal can be asked which tab it is in.
 */
/** Must stay synchronous: see the note in restoreTerminals about splits. */
function openFor(
  folder: string,
  rec: TerminalRecord,
  reuse?: vscode.Terminal,
  splitOf?: vscode.Terminal,
): vscode.Terminal {
  const term =
    reuse ??
    vscode.window.createTerminal({
      name: rec.title ?? rec.name,
      cwd: rec.cwd,
      ...(splitOf ? { location: { parentTerminal: splitOf } } : {}),
    });
  term.show(false);
  if (rec.app !== 'shell') {
    const app = rec.app;
    const shell = shellKindOf(vscode.env.shell);
    const session = rec.session;
    typeAgentLine(
      term,
      (inlineReset) => resumeCommand(app, session ?? undefined, shell, inlineReset),
      shell,
      // The agent says it has no such conversation: remember that, or the same dead row comes
      // back ticked at every reopen and fails the same way.
      session
        ? () => {
            const ix = readIndex(folder);
            if (markResumeFailed(ix, session, new Date().toISOString())) {
              writeIndex(ix);
            }
          }
        : undefined,
    );
    return term;
  }
  // A plain shell: put the command back on the prompt WITHOUT running it.
  // Reopening a window must never re-run a deploy, a migration or an rm.
  if (rec.lastCommand) {
    typeInto(term, rec.lastCommand, false);
  }
  return term;
}

/** Whether the picker would pre-tick this record: the counts must match what Enter restores. */
function wouldTick(rec: TerminalRecord): boolean {
  return (
    rec.app !== 'shell' &&
    !rec.resumeFailedAt &&
    openAtLastClose(rec, previousEnd) &&
    (!cfg('showPreviews', true) || conversationExists(rec.app, rec.session, rec.cwd))
  );
}

function iconFor(app: App): string {
  return app === 'shell' ? 'terminal' : 'comment-discussion';
}

async function offerRestoreOnStartup(folder: string, handed?: Handed): Promise<void> {
  // Counted over what the picker will show: history hidden behind its last row is not announced.
  const offered = splitOffer(await offerable(folder, handed)).shown;
  noteTold(offered);
  startupLooked = true;
  const n = offered.filter(wouldTick).length;
  const elsewhere = offered.filter((t) => !t.closedAt && wouldTick(t)).length;
  const shells = offered.length - n;
  const offer = startupOffer(cfg('promptOnStartup', true), n, !!handed);
  if (offer === 'none') {
    return;
  }
  if (offer === 'picker') {
    await restoreTerminals(folder, handed);
    return;
  }
  const pick = await vscode.window.showInformationMessage(
    `Visual Impression: ${n} agent terminal${n === 1 ? '' : 's'} ${elsewhere ? `to bring back (${elsewhere} open in another window now)` : 'open when this window last closed'}` +
      (shells ? ` (and ${shells} more listed unticked).` : '.'),
    'Restore…',
    'Not now',
    "Don't ask again",
  );
  if (pick === 'Restore…') {
    await restoreTerminals(folder);
  } else if (pick === "Don't ask again") {
    await vscode.workspace
      .getConfiguration('visualImpression')
      .update('promptOnStartup', false, vscode.ConfigurationTarget.Global);
  }
}

// ----------------------------------------------------------------- layout ----

/** The terminal set the last successful reading covered, to not repeat it. */
let probedKeys: string[] = [];
let probedAt = 0;
/** When the window lost focus, or 0 while it has it. */
let blurredAt = 0;
let blurTimer: NodeJS.Timeout | undefined;

/**
 * The window gained or lost focus. Losing it arms the automatic pass, which
 * fires once the grace period has gone by with the window still unfocused;
 * gaining it disarms the pass, and tells a walk in progress to stop.
 */
function onWindowState(folder: string, focused: boolean): void {
  if (focused) {
    if (blurTimer) {
      clearTimeout(blurTimer);
      blurTimer = undefined;
    }
    blurredAt = 0;
    return;
  }
  // The event also fires for changes other than focus; one departure arms
  // the pass once, and the time it is measured from is the first report.
  if (blurTimer) {
    return;
  }
  if (!blurredAt) {
    blurredAt = Date.now();
  }
  if (cfg<string>('rememberLayout', 'manual') !== 'onBlur') {
    return;
  }
  blurTimer = setTimeout(() => {
    blurTimer = undefined;
    void rememberLayout(folder, true);
  }, graceMs());
}

function graceMs(): number {
  return Math.max(2, cfg('rememberLayoutAfterSeconds', 20)) * 1000;
}

/**
 * Read which terminals share a tab and write it into the index, so that
 * reopening the project can rebuild the arrangement rather than guess at it.
 *
 * `quiet` is the automatic pass. It runs only under the conditions
 * `autoReadVerdict` spells out, is interrupted the moment the window is in
 * use again, and hands focus to the terminal that was active -- the API
 * cannot say where focus really was, which is why this pass is opt-in.
 */
async function rememberLayout(folder: string, quiet: boolean): Promise<void> {
  const mode = cfg<string>('rememberLayout', 'manual');
  if (mode === 'off') {
    return;
  }
  const before = vscode.window.activeTerminal;

  const byKey = new Map<string, vscode.Terminal>();
  for (const t of vscode.window.terminals) {
    const pid = await pidOf(t);
    if (pid !== null) {
      byKey.set(liveKeys.get(t) ?? keyFor(t, pid), t);
    }
  }
  const ids = [...byKey.keys()];
  if (quiet) {
    const verdict = autoReadVerdict({
      mode,
      focused: vscode.window.state.focused,
      unfocusedForMs: blurredAt ? Date.now() - blurredAt : 0,
      graceMs: graceMs(),
      terminals: ids.length,
      hasActiveTerminal: before !== undefined,
      unchanged: sameTerminals(ids, probedKeys),
      lastReadAgeMs: Date.now() - probedAt,
    });
    if (verdict !== 'read') {
      return;
    }
  } else if (ids.length < 2) {
    return;
  }

  const keyOf = (t: vscode.Terminal | undefined): string | undefined => {
    for (const [k, v] of byKey) {
      if (v === t) {
        return k;
      }
    }
    return undefined;
  };
  const remote = Boolean(vscode.env.remoteName);
  const activateTimeoutMs = remote ? 1000 : 300;
  const nextGraceMs = remote ? 350 : 120;
  const focusBeatMs = remote ? 150 : 40;
  let missedActivate = false;

  const activateTarget = async (target: vscode.Terminal): Promise<boolean> => {
    if (vscode.window.activeTerminal === target) {
      // Still show(false) to ensure the terminal panel holds focus before
      // `focusNextPane` runs; no activeTerminal change event will fire.
      target.show(false);
      await delay(focusBeatMs);
      return vscode.window.activeTerminal === target;
    }
    const arrived = waitForActive((t) => t === target, activateTimeoutMs);
    target.show(false);
    await arrived;
    return vscode.window.activeTerminal === target;
  };

  const probe: PaneProbe = {
    ids,
    activate: async (id) => {
      const target = byKey.get(id);
      if (!target) {
        return;
      }
      if (!(await activateTarget(target))) {
        // Retry once in case a remote RPC lag spike delayed the first focus.
        if (!(await activateTarget(target))) {
          missedActivate = true;
        }
      }
    },
    next: async () => {
      const beforeTerm = vscode.window.activeTerminal;
      let changed = false;
      let finish: (() => void) | undefined;
      // Subscribe BEFORE invoking the command so an event that arrives while
      // the command promise is still in flight (common over Remote SSH /
      // Tunnel) is never missed, and stale events from earlier steps cannot
      // resolve this wait.
      const sub = vscode.window.onDidChangeActiveTerminal((t) => {
        if (t !== beforeTerm) {
          changed = true;
          finish?.();
        }
      });
      try {
        await vscode.commands.executeCommand('workbench.action.terminal.focusNextPane');
        if (!changed && vscode.window.activeTerminal === beforeTerm) {
          await new Promise<void>((resolve) => {
            const timeout = setTimeout(resolve, nextGraceMs);
            finish = () => {
              clearTimeout(timeout);
              resolve();
            };
          });
        }
      } finally {
        sub.dispose();
      }
    },
    active: () => keyOf(vscode.window.activeTerminal),
    // Only the automatic pass gives way: the command was asked for.
    interrupted: () => quiet && vscode.window.state.focused,
  };

  let tabs: string[][] | null;
  try {
    tabs = await probeGroups(probe);
  } finally {
    before?.show(false); // the terminal that was active, which is all the API can say
  }
  if (!tabs || (quiet && missedActivate)) {
    return; // interrupted or focus stalled: do not overwrite a good reading with a degraded one
  }

  const ix = readIndex(folder);
  const resolved = resolveLayoutTabs(tabs, ix.terminals);
  // The walk only sees what is on screen. A conversation closed earlier and
  // not brought back yet keeps the tab it was last read in, or restoring it
  // later would have nothing to go on.
  const known = knownLayoutTokens(ix.terminals);
  for (const t of resolved.flat()) {
    known.add(t);
  }
  const oldTabs = resolveLayoutTabs(ix.layout?.tabs ?? [], ix.terminals);
  ix.layout = { tabs: mergeLayout(resolved, oldTabs, known), at: new Date().toISOString() };
  writeIndex(ix);
  probedKeys = ids;
  probedAt = Date.now();

  if (!quiet) {
    const shape = resolved.map((t) => t.length).join(' + ');
    const said = `Visual Impression: remembered ${resolved.length} tab${resolved.length === 1 ? '' : 's'} (${shape} pane${ids.length === 1 ? '' : 's'}).`;
    if (missedActivate) {
      void vscode.window.showWarningMessage(
        `${said} Focus did not reach every terminal, so some panes may be filed as tabs of their own -- run it again if the shape is wrong.`,
      );
    } else {
      void vscode.window.showInformationMessage(said);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait until `onDidChangeActiveTerminal` reports a terminal matching `match`,
 * or `ms` elapses. Always subscribed before triggering the focus move.
 */
function waitForActive(match: (t: vscode.Terminal | undefined) => boolean, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      sub.dispose();
      clearTimeout(timeout);
      resolve(ok);
    };
    const sub = vscode.window.onDidChangeActiveTerminal((t) => {
      if (match(t)) {
        finish(true);
      }
    });
    const timeout = setTimeout(() => finish(match(vscode.window.activeTerminal)), ms);
  });
}

// ---------------------------------------------------------------- status ----

async function showStatus(folder: string): Promise<void> {
  await scan(folder);
  const ix = readIndex(folder);
  const lines: string[] = [`# Visual Impression`, '', folder, ''];

  const live = ix.terminals.filter((t) => !t.closedAt);
  const gone = ix.terminals
    .filter((t) => t.closedAt)
    .sort((a, b) => Date.parse(b.closedAt!) - Date.parse(a.closedAt!));

  lines.push('## Open now', '');
  lines.push(...(live.length ? live.map((t) => row(t)) : ['(none)']));
  lines.push('', '## Recoverable', '');
  lines.push(...(gone.length ? gone.map((t) => row(t)) : ['(none)']));
  if (ix.layout?.tabs.length) {
    lines.push(
      '',
      '## Arrangement',
      '',
      `${ix.layout.tabs.length} tab(s), ${ix.layout.tabs.map((t) => t.length).join(' + ')} pane(s), read ${ago(ix.layout.at)}`,
    );
  }
  lines.push('', '---', '', `Index: ${indexPath(folder)}`);

  const doc = await vscode.workspace.openTextDocument({
    content: lines.join('\n'),
    language: 'markdown',
  });
  await vscode.window.showTextDocument(doc, { preview: true });
}

function row(t: TerminalRecord): string {
  const p = cfg('showPreviews', true) && t.session ? getPreview(t.app, t.session, t.cwd) : null;
  const title = p?.title ?? t.title ?? t.name;
  const when = t.closedAt
    ? `closed ${ago(t.closedAt)}`
    : t.source === 'hub'
      ? 'open elsewhere'
      : ownedKeys.has(t.key)
        ? 'open in this window'
        : openWhere(t.window);
  const parts = [`- **[${t.app}]** ${title}${t.origin ? ` (${t.origin})` : ''} — _${when}_`];
  if (p?.lastPrompt) {
    parts.push(`  - › ${oneLine(p.lastPrompt, 140)}`);
  }
  if (p?.lastReply) {
    parts.push(`  - ‹ ${oneLine(p.lastReply, 140)}`);
  }
  if (t.app === 'shell' && t.lastCommand) {
    parts.push(`  - $ ${oneLine(t.lastCommand, 140)}`);
  }
  if (!t.session && t.app !== 'shell') {
    parts.push(`  - ${noSessionNote(t.app)}`);
  }
  return parts.join('\n');
}

async function forgetWorkspace(folder: string): Promise<void> {
  const yes = await vscode.window.showWarningMessage(
    'Delete the recorded history for this project? Open terminals are recorded again on the next scan.',
    { modal: true },
    'Delete',
  );
  if (yes === 'Delete') {
    deleteIndex(folder);
    void vscode.window.showInformationMessage('Visual Impression: history cleared.');
  }
}

function ago(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return 'unknown';
  }
  const m = Math.floor(ms / 60000);
  if (m < 60) {
    return `${Math.max(0, m)}m ago`;
  }
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}
