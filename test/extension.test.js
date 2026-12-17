// Tests for the parts of the extension that do not need a running VS Code:
// the matcher, the transcript reader and the on-disk index. Run with
//
//   npm test
//
// which compiles first, so these exercise out/*.js -- the files that actually
// ship -- rather than the TypeScript sources.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT = path.join(__dirname, '..', 'out');
const { descendants, isShellAlive, isShellIdle, parsePs, readProcTable } = require(path.join(OUT, 'procs.js'));
const { pickCodexRollout, listRollouts, invalidateRolloutCache, normalisePath } = require(path.join(OUT, 'resolve.js'));
const { findCodexLog, getPreview, oneLine } = require(path.join(OUT, 'preview.js'));
const store = require(path.join(OUT, 'store.js'));
const { probeGroups, autoReadVerdict, LAYOUT_STALE_MS } = require(path.join(OUT, 'layout.js'));

// ---------------------------------------------------------------- fixtures --

function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windoalls-ext-'));
  return dir;
}

function withHome(dir, fn) {
  const real = process.env.USERPROFILE;
  const realHome = process.env.HOME;
  process.env.USERPROFILE = dir;
  process.env.HOME = dir;
  try {
    return fn();
  } finally {
    process.env.USERPROFILE = real;
    process.env.HOME = realHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Writes a rollout. `named` is the uuid in the FILE NAME and `sessionId` the
 * one inside session_meta; they differ for every segment after a resume.
 *
 * `pad` inflates session_meta past any fixed read buffer, because real ones
 * run to ~20 KB and a fixed buffer silently discards every file.
 */
function writeRollout(home, { named, sessionId, cwd, source = 'vscode', started, modified, pad = 0, prompt = 'hello', reply = 'done' }) {
  const d = new Date(started);
  const dir = path.join(home, '.codex', 'sessions', String(d.getFullYear()),
    String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${d.toISOString().replace(/[:.]/g, '-')}-${named}.jsonl`);
  const meta = {
    timestamp: new Date(started).toISOString(),
    type: 'session_meta',
    payload: {
      id: named, session_id: sessionId, cwd, source,
      originator: 'codex-tui', timestamp: new Date(started).toISOString(),
      filler: 'x'.repeat(pad),
    },
  };
  const lines = [
    JSON.stringify(meta),
    JSON.stringify({ timestamp: new Date(started).toISOString(), type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } }),
    JSON.stringify({ timestamp: new Date(started).toISOString(), type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: reply } }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  fs.utimesSync(file, new Date(modified ?? started), new Date(modified ?? started));
  return file;
}

const CONV = '01a11bd7-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SEG2 = 'ffffffff-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = '01a15313-cccc-4ccc-8ccc-cccccccccccc';

function rollout(sessionId, cwd, source, modified) {
  return { file: `${sessionId}.jsonl`, sessionId, cwd, source, started: modified, modified };
}

// ----------------------------------------------------------------- matcher --

test('pickCodexRollout: matches a vscode session in this workspace', () => {
  const rows = [rollout(CONV, 'C:\\work\\repo', 'vscode', 100)];
  assert.strictEqual(pickCodexRollout(rows, 'C:\\work\\repo'), CONV);
});

test('pickCodexRollout: ignores a trailing slash', () => {
  const rows = [rollout(CONV, 'C:\\work\\repo\\', 'vscode', 100)];
  assert.strictEqual(pickCodexRollout(rows, 'C:\\work\\repo'), CONV);
});

// Case is not a cosmetic difference everywhere. On Windows these are one
// directory and the session belongs to this terminal; on Linux they are two,
// and claiming the rollout would drop the wrong conversation into the tab.
test('pickCodexRollout: folds case only where the filesystem does', () => {
  const rows = [rollout(CONV, 'C:\\Work\\Repo', 'vscode', 100)];
  const got = pickCodexRollout(rows, 'c:\\work\\repo');
  if (process.platform === 'win32') {
    assert.strictEqual(got, CONV);
  } else {
    assert.strictEqual(got, null, 'two paths differing only by case are two directories here');
  }
});

test('pickCodexRollout: ignores another workspace', () => {
  const rows = [rollout(CONV, 'C:\\work\\other', 'vscode', 100)];
  assert.strictEqual(pickCodexRollout(rows, 'C:\\work\\repo'), null);
});

test('pickCodexRollout: ignores a terminal-tab session, which is not ours', () => {
  // The inverse of the rule in wt-snapshot-scan.ps1. A rollout without
  // source=vscode belongs to a Windows Terminal tab, and that tool claims it.
  const rows = [rollout(CONV, 'C:\\work\\repo', 'cli', 100)];
  assert.strictEqual(pickCodexRollout(rows, 'C:\\work\\repo'), null);
});

test('pickCodexRollout: ignores a subagent, whose source is an object', () => {
  const rows = [rollout(CONV, 'C:\\work\\repo', '', 100)];
  assert.strictEqual(pickCodexRollout(rows, 'C:\\work\\repo'), null);
});

test('pickCodexRollout: skips a session another terminal already claimed', () => {
  const rows = [
    rollout(CONV, 'C:\\work\\repo', 'vscode', 200),
    rollout(OTHER, 'C:\\work\\repo', 'vscode', 100),
  ];
  assert.strictEqual(pickCodexRollout(rows, 'C:\\work\\repo', new Set([CONV])), OTHER);
});

test('pickCodexRollout: prefers the most recently written', () => {
  const rows = [
    rollout(CONV, 'C:\\work\\repo', 'vscode', 100),
    rollout(OTHER, 'C:\\work\\repo', 'vscode', 900),
  ];
  assert.strictEqual(pickCodexRollout(rows, 'C:\\work\\repo'), OTHER);
});

test('pickCodexRollout: returns null rather than guessing with no cwd', () => {
  const rows = [rollout(CONV, 'C:\\work\\repo', 'vscode', 100)];
  assert.strictEqual(pickCodexRollout(rows, ''), null);
});

// ------------------------------------------------------- reading rollouts --

test('listRollouts: parses a session_meta far longer than any read buffer', () => {
  // The real bug: session_meta carries the whole environment context and runs
  // to ~20 KB, so a fixed 8 KB buffer finds no newline and discards the file.
  const home = tempHome();
  withHome(home, () => {
    writeRollout(home, { named: CONV, sessionId: CONV, cwd: 'C:\\work\\repo', started: Date.now(), pad: 120_000 });
    invalidateRolloutCache();
    const rows = listRollouts(0);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].sessionId, CONV);
  });
});

test('listRollouts: skips a file that is not a rollout', () => {
  const home = tempHome();
  withHome(home, () => {
    const dir = path.join(home, '.codex', 'sessions', '2026', '10', '20');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rollout-broken.jsonl'), 'not json\n', 'utf8');
    invalidateRolloutCache();
    assert.strictEqual(listRollouts(0).length, 0);
  });
});

test('findCodexLog: a conversation spans several files, named after themselves', () => {
  // The second field bug: matching on the file name only ever finds the first
  // segment, so every `codex resume` since is invisible.
  const home = tempHome();
  withHome(home, () => {
    const t0 = Date.now() - 3 * 3600_000;
    writeRollout(home, { named: CONV, sessionId: CONV, cwd: 'C:\\work\\repo', started: t0, modified: t0 });
    const second = writeRollout(home, {
      named: SEG2, sessionId: CONV, cwd: 'C:\\work\\repo',
      started: t0 + 3600_000, modified: Date.now(), prompt: 'the newest thing I asked',
    });
    invalidateRolloutCache();
    assert.strictEqual(findCodexLog(CONV), second);
    assert.strictEqual(findCodexLog(SEG2), null, 'SEG2 names a file but is nobody\'s session id');
  });
});

test('getPreview: reads prompt and reply out of the newest segment', () => {
  const home = tempHome();
  withHome(home, () => {
    const t0 = Date.now() - 3600_000;
    writeRollout(home, { named: CONV, sessionId: CONV, cwd: 'C:\\work\\repo', started: t0, modified: t0, prompt: 'old', reply: 'old reply' });
    writeRollout(home, {
      named: SEG2, sessionId: CONV, cwd: 'C:\\work\\repo', started: t0 + 1000, modified: Date.now(),
      prompt: 'the newest thing I asked', reply: 'and the newest answer',
    });
    invalidateRolloutCache();
    const p = getPreview('codex', CONV, 'C:\\work\\repo');
    assert.ok(p, 'expected a preview');
    assert.strictEqual(p.lastPrompt, 'the newest thing I asked');
    assert.strictEqual(p.lastReply, 'and the newest answer');
  });
});

test('getPreview: nothing for an unknown session or a plain shell', () => {
  const home = tempHome();
  withHome(home, () => {
    invalidateRolloutCache();
    assert.strictEqual(getPreview('codex', 'deadbeef-0000-4000-8000-000000000000', ''), null);
    assert.strictEqual(getPreview('shell', CONV, ''), null);
    assert.strictEqual(getPreview('codex', '', ''), null);
  });
});

// ------------------------------------------------------------ process tree --

test('descendants: walks children, grandchildren and no further than asked', () => {
  const procs = [
    { pid: 2, ppid: 1, name: 'pwsh.exe', commandLine: '' },
    { pid: 3, ppid: 2, name: 'node.exe', commandLine: 'codex' },
    { pid: 4, ppid: 3, name: 'child.exe', commandLine: '' },
    { pid: 9, ppid: 99, name: 'elsewhere.exe', commandLine: '' },
  ];
  const got = descendants(procs, 1).map((p) => p.pid).sort();
  assert.deepStrictEqual(got, [2, 3, 4]);
});

test('descendants: survives a parent/child cycle', () => {
  const procs = [
    { pid: 2, ppid: 1, name: 'a', commandLine: '' },
    { pid: 3, ppid: 2, name: 'b', commandLine: '' },
    { pid: 2, ppid: 3, name: 'a-again', commandLine: '' },
  ];
  const got = descendants(procs, 1).map((p) => p.pid);
  assert.ok(got.length < 10, 'must terminate');
});

// ------------------------------------------------------------------ index --

test('store: slug lines up with how Claude encodes a project path', () => {
  assert.strictEqual(store.slugFor('C:\\work\\repo'), 'C--work-repo');
});

test('store: round-trips an index', () => {
  const home = tempHome();
  withHome(home, () => {
    const ix = store.readIndex('C:\\work\\repo');
    assert.deepStrictEqual(ix.terminals, []);
    ix.terminals.push({
      key: '1:pwsh', name: 'codex', cwd: 'C:\\work\\repo', shellPid: 1,
      app: 'codex', session: CONV, title: 'A thread',
      openedAt: new Date().toISOString(), lastSeen: new Date().toISOString(), closedAt: null,
    });
    store.writeIndex(ix);
    const back = store.readIndex('C:\\work\\repo');
    assert.strictEqual(back.terminals.length, 1);
    assert.strictEqual(back.terminals[0].session, CONV);
  });
});

test('store: an unreadable index reads as empty rather than throwing', () => {
  const home = tempHome();
  withHome(home, () => {
    fs.mkdirSync(store.stateDir(), { recursive: true });
    fs.writeFileSync(store.indexPath('C:\\work\\repo'), '{ not json', 'utf8');
    assert.deepStrictEqual(store.readIndex('C:\\work\\repo').terminals, []);
  });
});

// The index used to live beside the Windows terminal tool this grew out of.
// A published extension cannot leave a ~/.wt-tabs directory on a stranger's
// machine, so it moved -- and has to bring an existing history with it.
test('store: an index from the old location is moved, once', () => {
  const home = tempHome();
  withHome(home, () => {
    const folder = '/w/repo';
    const old = path.join(store.legacyStateDir(), store.slugFor(folder) + '.json');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, JSON.stringify({ version: 1, folder, terminals: [{ key: 'kept' }] }));

    assert.strictEqual(store.migrateLegacyIndex(folder), old);
    assert.strictEqual(fs.existsSync(old), false, 'the old copy must not be left to go stale');
    assert.deepStrictEqual(store.readIndex(folder).terminals.map((t) => t.key), ['kept']);
    assert.strictEqual(store.migrateLegacyIndex(folder), null, 'nothing left to move');
  });
});

test('store: migrating never overwrites an index already in the new place', () => {
  const home = tempHome();
  withHome(home, () => {
    const folder = '/w/repo';
    const old = path.join(store.legacyStateDir(), store.slugFor(folder) + '.json');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, JSON.stringify({ version: 1, folder, terminals: [{ key: 'stale' }] }));
    fs.mkdirSync(store.stateDir(), { recursive: true });
    fs.writeFileSync(store.indexPath(folder), JSON.stringify({ version: 1, folder, terminals: [{ key: 'current' }] }));

    assert.strictEqual(store.migrateLegacyIndex(folder), null);
    assert.deepStrictEqual(store.readIndex(folder).terminals.map((t) => t.key), ['current']);
  });
});

test('store: the state directory can be moved, and ~ means home', () => {
  const home = tempHome();
  withHome(home, () => {
    try {
      store.setStateDir('~/elsewhere');
      assert.strictEqual(store.stateDir(), path.join(home, 'elsewhere'));
      store.setStateDir(path.join(home, 'absolute'));
      assert.strictEqual(store.stateDir(), path.join(home, 'absolute'));
      store.setStateDir('   ');
      assert.strictEqual(store.stateDir(), path.join(home, '.visual-impression'));
    } finally {
      store.setStateDir('');
    }
  });
});

test('store: prunes closed terminals past the window but never open ones', () => {
  const old = new Date(Date.now() - 30 * 86400_000).toISOString();
  const ix = {
    version: 1, folder: 'C:\\work\\repo', updatedAt: '',
    terminals: [
      { key: 'a', closedAt: old },
      { key: 'b', closedAt: new Date().toISOString() },
      { key: 'c', closedAt: null },
    ],
  };
  store.pruneHistory(ix, 14);
  assert.deepStrictEqual(ix.terminals.map((t) => t.key), ['b', 'c']);
});

// 2026-12-11: a project closed on 11-07 and opened again on 12-11 had nothing to bring back. The
// first scan after opening it counted fourteen days from today and dropped every record.
test('REGRESSION -- store: a project left alone for a month keeps what was open when it was last used', () => {
  const ago = (days) => new Date(Date.now() - days * 86400_000).toISOString();
  const ix = {
    version: 1, folder: 'D:\\dataset', updatedAt: '',
    terminals: [
      { key: 'ancient', closedAt: ago(60) },
      { key: 'last-a', closedAt: ago(34) },
      { key: 'last-b', closedAt: ago(34.1) },
      { key: 'new', closedAt: null },
    ],
  };
  store.pruneHistory(ix, 14);
  assert.deepStrictEqual(ix.terminals.map((t) => t.key), ['last-a', 'last-b', 'new'],
    'the window counts back from the last use, so only what was already old then is forgotten');

  // Once the project is in use again, the month-old records age out like any others.
  ix.terminals.find((t) => t.key === 'new').closedAt = ago(0);
  store.pruneHistory(ix, 14);
  assert.deepStrictEqual(ix.terminals.map((t) => t.key), ['new']);

  const open = { version: 1, folder: '/w', updatedAt: '', terminals: [{ key: 'x', closedAt: null }, { key: 'y', closedAt: 'not a date' }] };
  store.pruneHistory(open, 14);
  assert.deepStrictEqual(open.terminals.map((t) => t.key), ['x', 'y'], 'nothing has closed: nothing to forget');
});

const rec = (over) => Object.assign({
  key: 'k', name: 'bash', cwd: '/w', shellPid: 1, app: 'claude', session: null,
  title: null, openedAt: '', lastSeen: '', closedAt: null,
  lastCommand: null, lastCommandAt: null,
}, over);
const ixOf = (...terminals) => ({ version: 1, folder: '/w', updatedAt: '', terminals });

test('restorable: offers closed records, newest first', () => {
  const ix = ixOf(
    rec({ key: 'a', session: 'sa', closedAt: '2026-10-20T08:00:00.000Z' }),
    rec({ key: 'b', session: 'sb', closedAt: '2026-10-20T09:00:00.000Z' }),
    rec({ key: 'c', session: 'sc', closedAt: null }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key), ['b', 'a']);
});

// A window reload reconnects terminals under their original pids: activation
// marks every record closed, then the scan finds them live again. Offering one
// back would start a second agent on a conversation already running.
test('REGRESSION -- restorable: never offers a terminal that is on screen', () => {
  const ix = { version: 1, folder: 'C:\\work\\repo', updatedAt: '', terminals: [
    { key: '5320:pwsh', app: 'claude', closedAt: '2026-10-20T08:00:00.000Z' },
    { key: '4100:pwsh', app: 'claude', closedAt: '2026-10-20T08:00:00.000Z' },
  ] };
  const open = new Set(['5320:pwsh']);
  assert.deepStrictEqual(store.restorable(ix, open).map((t) => t.key), ['4100:pwsh']);
  assert.deepStrictEqual(store.restorable(ix, new Set(['5320:pwsh', '4100:pwsh'])), []);
});

// The assistant hub writes a record for a conversation it opened in its own
// window. Open, it is a running conversation nothing may resume again; closed
// by the hub, the picker offers it like one of ours.
test('restorable: a record another tool wrote is offered once its writer closes it', () => {
  const live = ixOf(
    rec({ key: 'hub:s1', session: 's1', closedAt: null, source: 'hub', origin: '助理中樞 · 工單 T-1' }),
    rec({ key: '77:pwsh', session: 's1', closedAt: '2026-10-20T08:00:00.000Z' }),
  );
  assert.deepStrictEqual(store.restorable(live).map((t) => t.key), []);
  const closed = ixOf(
    rec({ key: 'hub:s1', session: 's1', closedAt: '2026-10-20T09:00:00.000Z', source: 'hub', origin: '助理中樞 · 工單 T-1' }),
  );
  assert.deepStrictEqual(store.restorable(closed).map((t) => [t.key, t.origin]), [['hub:s1', '助理中樞 · 工單 T-1']]);
});

const REUSE = { kind: 'reuse' };
const TAB = { kind: 'tab' };
const splitOf = (parent) => ({ kind: 'split', parent });

/** planByLayout over n terminals with nothing remembered about them. */
const plain = (n, spares, perTab) =>
  store.planByLayout(
    Array.from({ length: n }, (_, i) => 'k' + i),
    [],
    spares,
    perTab,
  );

test('planByLayout: uses every revived terminal before opening a new one', () => {
  assert.deepStrictEqual(plain(3, 3).plan, [REUSE, REUSE, REUSE]);
  assert.deepStrictEqual(plain(2, 5).plan, [REUSE, REUSE]);
  assert.deepStrictEqual(plain(0, 3).plan, []);
});

// Opening a tab per terminal is what turned a four-pane project into four
// tabs showing one terminal each. New terminals go side by side instead.
test('planByLayout: splits the new terminals into one tab', () => {
  assert.deepStrictEqual(plain(3, 0).plan, [TAB, splitOf(0), splitOf(1)]);
  // A reused terminal is already in a pane, so it is never a parent: splitting
  // off it would rearrange the layout VS Code just rebuilt.
  assert.deepStrictEqual(plain(3, 1).plan, [REUSE, TAB, splitOf(1)]);
  // ...and it does not eat a slot in the tab the others are cut into.
  assert.deepStrictEqual(plain(5, 1, 2).plan, [REUSE, TAB, splitOf(1), TAB, splitOf(3)]);
});

// VS Code inserts a split immediately after its parent, so hanging every pane
// off the tab's first terminal builds the row backwards: 1, 2, 3 arrives as
// 1, 3, 2. Each pane names the one before it instead.
test('REGRESSION -- planByLayout: panes come out in the order given', () => {
  const { plan } = plain(4, 0, 4);
  assert.deepStrictEqual(plan, [TAB, splitOf(0), splitOf(1), splitOf(2)]);
  // Replay what VS Code does with that plan: splice each pane in after its
  // parent, and the row must read 0, 1, 2, 3.
  const row = [];
  plan.forEach((p, i) => {
    if (p.kind === 'split') {
      row.splice(row.indexOf(p.parent) + 1, 0, i);
    } else {
      row.push(i);
    }
  });
  assert.deepStrictEqual(row, [0, 1, 2, 3]);
});

test('planByLayout: starts another tab once a group is full', () => {
  assert.deepStrictEqual(plain(5, 0, 2).plan, [TAB, splitOf(0), TAB, splitOf(2), TAB]);
});

test('planByLayout: a list gives each tab its own number of panes', () => {
  assert.deepStrictEqual(plain(6, 0, [2, 1, 3]).plan, [
    TAB, splitOf(0), TAB, TAB, splitOf(3), splitOf(4),
  ]);
  // The last entry repeats rather than falling back to one per tab.
  assert.deepStrictEqual(plain(5, 0, [1, 2]).plan, [TAB, TAB, splitOf(1), TAB, splitOf(3)]);
});

test('planByLayout: one per tab is still available', () => {
  assert.deepStrictEqual(plain(3, 0, 1).plan, [TAB, TAB, TAB]);
  // Nonsense sizes must not produce a terminal with no parent.
  for (const bad of [0, -5, NaN, [], [0], ['x']]) {
    assert.deepStrictEqual(plain(2, 0, bad).plan, [TAB, TAB], String(bad));
  }
});

// The point of reading the arrangement: the picker lists conversations
// newest-closed first, the screen had them two in one tab and one beside.
test('planByLayout: a remembered arrangement decides the tabs and the order', () => {
  const { order, plan } = store.planByLayout(
    ['c', 'a', 'b'],
    [['a', 'b'], ['c']],
    0,
  );
  assert.deepStrictEqual(order, [1, 2, 0]);
  assert.deepStrictEqual(plan, [TAB, splitOf(0), TAB]);
});

test('planByLayout: what the arrangement does not mention follows at the end', () => {
  const { order, plan } = store.planByLayout(
    ['old1', 'a', 'b', 'old2'],
    [['a'], ['b']],
    0,
    2,
  );
  assert.deepStrictEqual(order, [1, 2, 0, 3]);
  assert.deepStrictEqual(plan, [TAB, TAB, TAB, splitOf(2)]);
});

test('planByLayout: a remembered terminal that is not being restored is skipped', () => {
  const { order, plan } = store.planByLayout(['a', 'c'], [['a', 'b', 'c']], 0);
  assert.deepStrictEqual(order, [0, 1]);
  assert.deepStrictEqual(plan, [TAB, splitOf(0)]);
});

// --------------------------------------------------------- layout probe ----

/** A window whose panes are arranged like `groups`, driven by the probe. */
function fakeWindow(groups, opts = {}) {
  const ids = groups.flat();
  const order = opts.listed ?? ids;
  let active;
  return {
    ids: order,
    steps: 0,
    async activate(id) {
      active = opts.deaf ? undefined : id;
    },
    async next() {
      this.steps++;
      const g = groups.find((x) => x.includes(active));
      if (!g) {
        return;
      }
      active = g[(g.indexOf(active) + 1) % g.length];
    },
    active: () => active,
  };
}

test('probeGroups: reads which terminals share a tab', async () => {
  const groups = [['a', 'b'], ['c'], ['d', 'e', 'f']];
  assert.deepStrictEqual(await probeGroups(fakeWindow(groups)), groups);
});

// focusNextPane wraps, so a tab is read as a cycle starting from whichever
// of its panes was created first. Membership is exact; the order is only the
// true one when the panes were split in the order they were created.
test('probeGroups: a tab reads as a cycle from its earliest pane', async () => {
  const win = fakeWindow([['a', 'b', 'c']], { listed: ['b', 'c', 'a'] });
  assert.deepStrictEqual(await probeGroups(win), [['b', 'c', 'a']]);
});

test('probeGroups: every terminal is accounted for exactly once', async () => {
  const groups = [['a', 'b', 'c'], ['d'], ['e', 'f']];
  const seen = (await probeGroups(fakeWindow(groups))).flat();
  assert.deepStrictEqual(seen.slice().sort(), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.strictEqual(new Set(seen).size, seen.length);
});

// If focus cannot be driven -- the window lost it mid-walk -- the reading
// must still terminate, and say the least wrong thing: one pane per tab.
test('probeGroups: a window that will not take focus still returns', async () => {
  const win = fakeWindow([['a', 'b'], ['c']], { deaf: true });
  assert.deepStrictEqual(await probeGroups(win), [['a'], ['b'], ['c']]);
  assert.strictEqual(win.steps, 0);
});

// The automatic pass must give way the moment the window is in use again:
// no further focus move, and no half-reading written down as if it were one.
test('REGRESSION -- probeGroups: interrupted before it starts, it moves nothing', async () => {
  const win = fakeWindow([['a', 'b'], ['c']]);
  win.interrupted = () => true;
  assert.strictEqual(await probeGroups(win), null);
  assert.strictEqual(win.steps, 0);
});

test('REGRESSION -- probeGroups: interrupted mid-walk, it stops at the next step', async () => {
  const win = fakeWindow([['a', 'b', 'c'], ['d']]);
  win.interrupted = () => win.steps >= 1;
  assert.strictEqual(await probeGroups(win), null, 'a partial reading is no reading');
  assert.strictEqual(win.steps, 1, 'one step was already under way; none after');
});

test('probeGroups: a probe without an interrupted() still reads as before', async () => {
  const groups = [['a', 'b'], ['c']];
  const win = fakeWindow(groups);
  delete win.interrupted;
  assert.deepStrictEqual(await probeGroups(win), groups);
});

// ---------------------------------------------------- automatic reading ----

/** The automatic pass at a moment where everything says "read". */
function readable(over = {}) {
  return {
    mode: 'onBlur',
    focused: false,
    unfocusedForMs: 30_000,
    graceMs: 20_000,
    terminals: 3,
    hasActiveTerminal: true,
    unchanged: false,
    lastReadAgeMs: 0,
    ...over,
  };
}

test('autoReadVerdict: only onBlur ever reads by itself', () => {
  assert.strictEqual(autoReadVerdict(readable()), 'read');
  assert.strictEqual(autoReadVerdict(readable({ mode: 'manual' })), 'manual');
  assert.strictEqual(autoReadVerdict(readable({ mode: 'off' })), 'off');
  assert.strictEqual(autoReadVerdict(readable({ mode: 'something-new' })), 'manual', 'an unknown mode does not move focus');
});

test('REGRESSION -- autoReadVerdict: a window in use is never walked', () => {
  assert.strictEqual(autoReadVerdict(readable({ focused: true })), 'focused');
});

test('autoReadVerdict: a glance at another window is not a departure', () => {
  assert.strictEqual(autoReadVerdict(readable({ unfocusedForMs: 1_000 })), 'too-soon');
  assert.strictEqual(autoReadVerdict(readable({ unfocusedForMs: 20_000 })), 'read', 'the grace period, exactly, is enough');
});

test('autoReadVerdict: nothing to read, or nothing to hand focus back to', () => {
  assert.strictEqual(autoReadVerdict(readable({ terminals: 1 })), 'too-few');
  assert.strictEqual(autoReadVerdict(readable({ hasActiveTerminal: false })), 'no-active-terminal');
});

test('autoReadVerdict: the same terminals are not re-read until the reading is stale', () => {
  assert.strictEqual(autoReadVerdict(readable({ unchanged: true, lastReadAgeMs: 60_000 })), 'fresh');
  assert.strictEqual(autoReadVerdict(readable({ unchanged: true, lastReadAgeMs: LAYOUT_STALE_MS })), 'read');
  assert.strictEqual(autoReadVerdict(readable({ unchanged: false, lastReadAgeMs: 0 })), 'read', 'a new terminal is worth a fresh reading');
});

// ------------------------------------------------- layout without a walk ----
// TAB, REUSE and splitOf are the placements declared for planByLayout above.

test('layoutOfPlan: the splits a restore opened share a tab, by their new keys', () => {
  const plan = [TAB, splitOf(0), splitOf(1), TAB, splitOf(3)];
  assert.deepStrictEqual(store.layoutOfPlan(['a', 'b', 'c', 'd', 'e'], plan), [
    ['a', 'b', 'c'],
    ['d', 'e'],
  ]);
});

test('layoutOfPlan: reused terminals are in a tab VS Code owns, so they are left out', () => {
  const plan = [REUSE, REUSE, TAB, splitOf(2)];
  assert.deepStrictEqual(store.layoutOfPlan(['r1', 'r2', 'a', 'b'], plan), [['a', 'b']]);
});

test('layoutOfPlan: a terminal that never reported a pid is skipped, its splits still grouped', () => {
  const plan = [TAB, splitOf(0), splitOf(1)];
  assert.deepStrictEqual(store.layoutOfPlan([undefined, 'b', 'c'], plan), [['b', 'c']]);
  assert.deepStrictEqual(store.layoutOfPlan([undefined, undefined], [TAB, splitOf(0)]), [], 'nothing known, nothing written');
});

test('mergeLayout: the fresh tabs come first and the old ones are trimmed to live records', () => {
  const known = new Set(['a', 'b', 'old1', 'old3']);
  const merged = store.mergeLayout([['a', 'b']], [['old1', 'old2'], ['gone'], ['old3', 'a']], known);
  assert.deepStrictEqual(merged, [['a', 'b'], ['old1'], ['old3']]);
});

test('mergeLayout: with nothing old it is just the fresh reading', () => {
  assert.deepStrictEqual(store.mergeLayout([['a'], ['b', 'c']], [], new Set()), [['a'], ['b', 'c']]);
});

test('isWorthRecording: keeps real work, drops navigation and noise', () => {
  assert.ok(store.isWorthRecording('npm run dev'));
  assert.ok(store.isWorthRecording('python train.py --epochs 40'));
  assert.ok(store.isWorthRecording('  pytest -k auth  '));
  for (const noise of ['', '   ', 'cd ../other', 'ls -la', 'pwd', 'clear', 'exit', 'LOGOUT']) {
    assert.strictEqual(store.isWorthRecording(noise), false, noise);
  }
  assert.strictEqual(store.isWorthRecording('x'.repeat(2001)), false);
});

// The restore types these in itself. Recording them would make a restored
// terminal remember nothing but the restore.
test('isWorthRecording: ignores the resume commands this extension sends', () => {
  assert.strictEqual(store.isWorthRecording('claude --resume abc-123'), false);
  assert.strictEqual(store.isWorthRecording('claude -c'), false);
  assert.strictEqual(store.isWorthRecording('codex resume abc-123'), false);
  assert.ok(store.isWorthRecording('codex exec "fix the build"'));
});

// A record is keyed by pid, so reopening the window writes the same
// conversation again under a new key. Six rows for one conversation and three
// empty shells is what that looked like before this.
test('REGRESSION -- restorable: one row per conversation, newest kept', () => {
  const ix = ixOf(
    rec({ key: 'old', session: 'same', closedAt: '2026-10-20T08:00:00.000Z' }),
    rec({ key: 'new', session: 'same', closedAt: '2026-10-20T09:00:00.000Z' }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key), ['new']);
});

test('REGRESSION -- restorable: never offers a conversation that is running', () => {
  const ix = ixOf(
    rec({ key: 'closed', session: 'same', closedAt: '2026-10-20T08:00:00.000Z' }),
    rec({ key: 'live', session: 'same', closedAt: null }),
  );
  assert.deepStrictEqual(store.restorable(ix), []);
});

// Closing a window stamps each terminal as its own event, milliseconds apart
// in whatever order the shells exit. Sorting on that shuffled the panes; the
// four closures are one event, and inside it the recorded order is the order
// they were on screen.
test('REGRESSION -- restorable: one window close keeps its on-screen order', () => {
  const ix = ixOf(
    rec({ key: 'left', session: 's1', closedAt: '2026-10-20T15:33:10.604Z' }),
    rec({ key: 'middle', session: 's2', closedAt: '2026-10-20T15:33:10.652Z' }),
    rec({ key: 'right', session: 's3', closedAt: '2026-10-20T15:33:10.637Z' }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key), ['left', 'middle', 'right']);
});

// But a terminal closed on its own, an hour before the window went, is a
// separate event -- and the newest event is still the one to offer first.
test('restorable: a separate, newer closure comes first', () => {
  const ix = ixOf(
    rec({ key: 'early', session: 's1', closedAt: '2026-10-20T14:00:00.000Z' }),
    rec({ key: 'a', session: 's2', closedAt: '2026-10-20T15:33:10.604Z' }),
    rec({ key: 'b', session: 's3', closedAt: '2026-10-20T15:33:10.500Z' }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key), ['a', 'b', 'early']);
});

test('restorable: a shell that ran nothing is not worth offering', () => {
  const ix = ixOf(
    rec({ key: 'empty', app: 'shell', closedAt: '2026-10-20T08:00:00.000Z' }),
    rec({ key: 'ran', app: 'shell', lastCommand: 'npm run dev', closedAt: '2026-10-20T08:00:00.000Z' }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key), ['ran']);
});

// Two different conversations are two rows, however alike they look.
test('restorable: keeps distinct sessions apart', () => {
  const ix = ixOf(
    rec({ key: 'a', session: 'one', closedAt: '2026-10-20T08:00:00.000Z' }),
    rec({ key: 'b', session: 'two', closedAt: '2026-10-20T09:00:00.000Z' }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key), ['b', 'a']);
});

// ------------------------------------------------------------------ posix --

test('parsePs: reads pid, ppid and the whole command line', () => {
  const out = [
    '  1     0 /sbin/launchd',
    '  842   1 -zsh',
    ' 1337 842 node /Users/me/.nvm/versions/node/v20.11.0/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    ' 1400 842 codex resume 01a11bd7-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '',
  ].join('\n');
  const procs = parsePs(out);
  assert.deepStrictEqual(procs.map((p) => p.pid), [1, 842, 1337, 1400]);
  assert.strictEqual(procs[1].ppid, 1);
  assert.strictEqual(procs[2].name, 'node');
  assert.strictEqual(procs[3].name, 'codex');
  // The uuid sits at the very end of the line, so nothing may be truncated.
  assert.ok(procs[3].commandLine.endsWith('01a11bd7-aaaa-4aaa-8aaa-aaaaaaaaaaaa'));
});

// macOS reports executable paths that contain spaces, which is exactly why
// `comm` is not one of the requested columns.
test('REGRESSION -- parsePs: survives a macOS path with spaces in it', () => {
  const line = ' 2201 1 /Applications/Visual Studio Code.app/Contents/MacOS/Electron --type=utility';
  const [p] = parsePs(line);
  assert.strictEqual(p.pid, 2201);
  assert.strictEqual(p.commandLine, '/Applications/Visual Studio Code.app/Contents/MacOS/Electron --type=utility');
});

test('parsePs: an lstart column becomes the start time, and the command line stays whole', () => {
  const out = [
    '  842     1 Wed Dec 16 00:17:01 2026 -zsh',
    '  901   842 Sun Dec  6 23:59:59 2026 /Applications/Visual Studio Code.app/Contents/MacOS/Electron --type=utility',
    ' 1400   842 Wed Dec 16 00:17:02 2026 codex resume 01a11bd7-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    '    3     2 Wed Dec 16 00:17:02 2026 ',
  ].join('\n');
  const procs = parsePs(out, true);
  assert.deepStrictEqual(procs.map((p) => p.pid), [842, 901, 1400]);
  assert.strictEqual(procs[0].started, String(Date.UTC(2026, 11, 16, 0, 17, 1) / 1000));
  assert.strictEqual(procs[1].started, String(Date.UTC(2026, 11, 6, 23, 59, 59) / 1000));
  assert.strictEqual(procs[1].commandLine, '/Applications/Visual Studio Code.app/Contents/MacOS/Electron --type=utility');
  assert.strictEqual(procs[2].name, 'codex');
  // A ps that ignored the column request yields nothing rather than a table with a date for a command.
  assert.deepStrictEqual(parsePs('  842     1 -zsh\n', true), []);
});

test('parsePs: skips headers, blank lines and argv-less kernel threads', () => {
  assert.deepStrictEqual(parsePs('  PID  PPID ARGS\n\n   3     2 \n'), []);
});

test('normalisePath: folds case only where the filesystem does', () => {
  assert.strictEqual(normalisePath('C:\\Work\\Repo\\', true), 'c:\\work\\repo');
  assert.strictEqual(normalisePath('/home/me/Api/', false), '/home/me/Api');
  assert.notStrictEqual(normalisePath('/home/me/Api', false), normalisePath('/home/me/api', false));
});

// ----------------------------------------------------------------- format --

test('oneLine: flattens and truncates', () => {
  assert.strictEqual(oneLine('a\n  b\tc'), 'a b c');
  assert.strictEqual(oneLine('x'.repeat(50), 10).length, 10);
  assert.strictEqual(oneLine(null), '');
});

// ------------------------------------------------------------- hand-off ----

const handoff = require(path.join(OUT, 'handoff.js'));

test('a hand-off link names an agent, ids and a prompt, and nothing else gets through', () => {
  const ok = handoff.parseHandoff('cwd=C%3A%2Fwork&agent=claude&task=T-abc123&session=6f1d2c3b-4a5e-4f60-9b7c-8d9e0f1a2b3c&prompt=%E8%AB%8B%E5%85%88%E8%AE%80&title=%E6%95%B4%E7%90%86');
  assert.deepStrictEqual(ok, {
    cwd: 'C:/work', agent: 'claude', task: 'T-abc123', project: undefined, session: '6f1d2c3b-4a5e-4f60-9b7c-8d9e0f1a2b3c',
    resume: false, prompt: '請先讀', title: '整理',
  });
  assert.strictEqual(handoff.parseHandoff('cwd=C%3A%2Fwork').agent, 'claude', 'claude is the default agent');
  assert.strictEqual(handoff.parseHandoff('cwd=C%3A%2Fwork&agent=codex&session=abc12345&resume=1').resume, true);
  assert.strictEqual(handoff.parseHandoff('cwd=C%3A%2Fwork&agent=antigravity&project=demo').agent, 'antigravity');
  assert.strictEqual(handoff.parseHandoff('cwd=C%3A%2Fwork&agent=agy&session=abc12345&resume=1').agent, 'antigravity');
  for (const bad of [
    '', 'agent=claude', // no folder
    'cwd=x&agent=gemini', // not one of the three agents
    'cwd=x&task=rm%20-rf', 'cwd=x&session=a%20b', // ids that are not ids
    'cwd=x&resume=1', // resume without a conversation
    'cwd=x&prompt=line%0Atwo', // a prompt with a newline
    'cwd=x&prompt=' + 'a'.repeat(501),
  ]) {
    assert.strictEqual(handoff.parseHandoff(bad), null, bad.slice(0, 40));
  }
});

test('the command typed is one of two programs with validated ids and a quoted prompt', () => {
  const req = { cwd: 'C:/w', agent: 'claude', session: 'abc12345-1', resume: false, prompt: "it's \"here\"" };
  // The agent's own line comes first; what follows it is the terminal reset, tested on its own below.
  const agentLine = (cmd, shell) => cmd.slice(0, cmd.length - handoff.resetAfter(shell).length);
  const typed = (r, shell) => {
    const cmd = handoff.handoffCommand(r, shell);
    assert.ok(cmd.endsWith(handoff.resetAfter(shell)), shell + ': ' + cmd);
    return agentLine(cmd, shell);
  };
  assert.strictEqual(typed(req, 'powershell'), `claude --session-id abc12345-1 'it''s "here"'`);
  assert.strictEqual(typed(req, 'posix'), `claude --session-id abc12345-1 'it'\\''s "here"'`);
  assert.strictEqual(typed(req, 'cmd'), `claude --session-id abc12345-1 "it's ""here"""`);
  assert.strictEqual(typed({ ...req, resume: true }, 'posix'), `claude --resume abc12345-1 'it'\\''s "here"'`);
  assert.strictEqual(typed({ cwd: 'C:/w', agent: 'codex', resume: false }, 'posix'), 'codex');
  assert.strictEqual(typed({ cwd: 'C:/w', agent: 'codex', session: 'abc12345', resume: true, prompt: 'go' }, 'powershell'), "codex resume abc12345 'go'");
  assert.strictEqual(typed({ cwd: 'C:/w', agent: 'antigravity', resume: false, prompt: 'check' }, 'powershell'), "agy --remote-control -i 'check'");
  assert.strictEqual(typed({ cwd: 'C:/w', agent: 'antigravity', session: 'abc12345-1', resume: true, prompt: 'go' }, 'posix'), "agy --remote-control --conversation abc12345-1 -i 'go'");
  assert.strictEqual(handoff.shellKindOf('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), 'powershell');
  assert.strictEqual(handoff.shellKindOf('C:/Program Files/PowerShell/7/pwsh.exe'), 'powershell');
  assert.strictEqual(handoff.shellKindOf('C:\\Windows\\System32\\cmd.exe'), 'cmd');
  assert.strictEqual(handoff.shellKindOf('/bin/zsh'), 'posix');
  assert.strictEqual(handoff.shellKindOf(undefined), 'posix');
});

test('after the agent, the typed line switches off every terminal mode a crashed agent leaves on', () => {
  const modes = ['?1049l', '?1000l', '?1002l', '?1003l', '?1004l', '?1006l', '?1015l', '?9001l', '?2004l', '<u', '?25h'];
  for (const shell of ['powershell', 'cmd', 'posix']) {
    const tail = handoff.resetAfter(shell);
    for (const mode of modes) {
      assert.ok(tail.includes('[' + mode), `${shell} lacks ${mode}: ${tail}`);
    }
    assert.ok(!tail.includes('\u001b'), `${shell}: the escape byte is spelt out, never typed raw`);
  }
  // A restored conversation gets the same tail; without an id the agent's own picker opens.
  assert.strictEqual(handoff.resumeCommand('claude', 'abc12345-1', 'posix'), 'claude --resume abc12345-1' + handoff.resetAfter('posix'));
  assert.strictEqual(handoff.resumeCommand('codex', undefined, 'powershell'), 'codex resume' + handoff.resetAfter('powershell'));
  // With shell integration the line is the agent's alone, and the reset is a command of its own,
  // typed only after an exit that was not clean -- the unknown counts as not clean.
  assert.strictEqual(handoff.resumeCommand('codex', 'abc12345', 'powershell', false), 'codex resume abc12345');
  assert.strictEqual(handoff.handoffCommand({ cwd: 'C:/w', agent: 'claude', session: 'abc12345-1', resume: true }, 'posix', false), 'claude --resume abc12345-1');
  for (const shell of ['powershell', 'cmd', 'posix']) {
    assert.ok(handoff.resetAfter(shell).endsWith(handoff.resetCommand(shell)), shell + ': the tail is the command, joined on');
    for (const mode of modes) {
      assert.ok(handoff.resetCommand(shell).includes('[' + mode), `${shell} reset lacks ${mode}`);
    }
  }
  assert.strictEqual(handoff.needsReset(0), false, 'a clean exit restored the terminal itself');
  assert.strictEqual(handoff.needsReset(1), true);
  assert.strictEqual(handoff.needsReset(130), true, 'killed');
  assert.strictEqual(handoff.needsReset(undefined), true, 'unknown: better a harmless reset than a dead terminal');

  // What the agent's output left on outranks the exit code.
  const E = '\x1b';
  const watch = (...chunks) => {
    const w = new handoff.ModeWatch();
    chunks.forEach((c) => w.feed(c));
    return w.left;
  };
  assert.strictEqual(watch(), undefined, 'nothing seen, nothing known');
  assert.strictEqual(watch('No conversation found with session ID: abc\r\n'), false, 'an error and out: no modes');
  assert.strictEqual(handoff.needsReset(1, false), false, 'a failed start that touched nothing gets no reset typed after it');
  assert.strictEqual(watch(`${E}[?1004h${E}[>1u${E}[?25l`, 'ui', `${E}[?25h${E}[<u${E}[?1004l`), false, 'a clean exit undid it all');
  assert.strictEqual(watch(`${E}[?1000;1006h`, 'ui'), true, 'killed with the mouse on');
  assert.strictEqual(handoff.needsReset(0, true), true, 'modes left on call for the reset whatever the exit code');
  assert.strictEqual(watch(`${E}[?1049h${E}[?10`, `49l`), false, 'a sequence cut across two chunks');
  assert.strictEqual(watch(`${E}[?1049h${E}`, `[?1049l`), false);
  assert.strictEqual(watch(`${E}[>1u`), true, 'kitty keyboard protocol pushed, never popped');
  assert.strictEqual(watch(`${E}[?25l`), true, 'cursor left hidden');
  assert.strictEqual(watch(`${E}[?2004h${E}[?9001h`), false, "bracketed paste and win32-input-mode are the shell's own");
});

test('the PowerShell and cmd tails really emit the sequences when run', { skip: process.platform !== 'win32' }, () => {
  const { spawnSync } = require('node:child_process');
  // The tail follows the agent's command; here a plain `echo` stands in for it.
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'echo agent' + handoff.resetAfter('powershell')], { encoding: 'latin1' });
  assert.strictEqual(ps.status, 0, ps.stderr);
  assert.ok(ps.stdout.includes('\u001b[?1000l') && ps.stdout.includes('\u001b[<u'), JSON.stringify(ps.stdout));
  // Typed at a cmd prompt the line is parsed by cmd alone; a batch file is the same parse, where a
  // spawn argument would be re-quoted by node first and read differently.
  const batch = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vi-reset-')), 'typed.cmd');
  fs.writeFileSync(batch, '@echo agent' + handoff.resetAfter('cmd') + '\r\n');
  const cmd = spawnSync('cmd.exe', ['/d', '/c', batch], { encoding: 'latin1' });
  assert.strictEqual(cmd.status, 0, cmd.stderr);
  assert.ok(cmd.stdout.includes('\u001b[?1000l') && cmd.stdout.includes('\u001b[?25h'), JSON.stringify(cmd.stdout));
});

// Folders are compared the way the platform compares them: on Windows either
// separator and any case; elsewhere a backslash is a character and Proj is not
// proj. Written per platform -- the Windows-only spelling failed on Linux,
// where the code was right and the test was not (2026-10-29).
test('a parked hand-off is taken only by the window with that folder, and only while fresh', () => {
  const win = process.platform === 'win32';
  const proj = win ? 'C:\\Work\\Proj' : '/home/me/Work/Proj';
  const pending = { cwd: proj, agent: 'codex', resume: false, at: 1_000_000 };
  const same = win ? 'c:/work/proj/' : '/home/me/Work/Proj/';
  assert.deepStrictEqual(handoff.pendingFor(pending, same, 1_000_000 + 5_000), pending);
  assert.strictEqual(handoff.pendingFor(pending, win ? 'C:/Work/Other' : '/home/me/Work/Other', 1_000_000 + 5_000), null);
  if (!win) {
    assert.strictEqual(handoff.pendingFor(pending, '/home/me/work/proj', 1_000_000 + 5_000), null, 'case matters off Windows');
  }
  assert.strictEqual(handoff.pendingFor(pending, proj, 1_000_000 + handoff.PENDING_HANDOFF_MS + 1), null);
  assert.strictEqual(handoff.pendingFor(undefined, proj), null);
  assert.strictEqual(handoff.pendingFor(pending, undefined, 1_000_000), null);
});

// Linux reads /proc, not ps: procps ps prints '?' for every byte it cannot show
// in the current locale, and a Chinese prompt on an agent's command line came
// back mangled on a machine whose locale was not UTF-8 (2026-10-29).
test('readProcTable: argv comes back in its own bytes, ppid survives a command name with ") " in it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-proc-'));
  try {
    const put = (pid, stat, argv) => {
      fs.mkdirSync(path.join(root, String(pid)));
      fs.writeFileSync(path.join(root, String(pid), 'stat'), stat);
      fs.writeFileSync(path.join(root, String(pid), 'cmdline'), Buffer.from(argv.map((a) => a + '\0').join(''), 'utf8'));
    };
    put(100, '100 (bash) S 1 100 100 0', ['/bin/bash']);
    put(200, '200 (we) ird) S 100 200 100 0', ['/usr/bin/node', 'cli.js', '請先完整閱讀交接摘要 許功蓋']);
    put(300, '300 (kworker/0:1) I 2 0 0 0', []);
    fs.mkdirSync(path.join(root, 'self'));
    const procs = readProcTable(root).sort((a, b) => a.pid - b.pid);
    assert.deepStrictEqual(procs.map((p) => [p.pid, p.ppid, p.name]), [[100, 1, 'bash'], [200, 100, 'node']]);
    assert.strictEqual(procs[1].commandLine, '/usr/bin/node cli.js 請先完整閱讀交接摘要 許功蓋');
    assert.deepStrictEqual(readProcTable(path.join(root, 'absent')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readProcTable: a process carries its start, so a pid handed out again after a reboot reads as another process', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-proc-'));
  try {
    // stat: pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt
    // majflt cmajflt utime stime cutime cstime priority nice threads itreal starttime
    const stat = (pid, ppid, start) => `${pid} (bash) S ${ppid} ${pid} ${pid} 34816 ${pid} 4194304 1 0 0 0 0 0 0 0 20 0 1 0 ${start} 9 9`;
    const boot = (btime) => fs.writeFileSync(path.join(root, 'stat'), `cpu  1 2 3\nbtime ${btime}\nprocesses 9\n`);
    fs.mkdirSync(path.join(root, '4242'));
    fs.writeFileSync(path.join(root, '4242', 'cmdline'), '/bin/bash\0');
    fs.writeFileSync(path.join(root, '4242', 'stat'), stat(4242, 1, 51234));
    boot(1761800000);
    const before = readProcTable(root)[0].started;
    assert.strictEqual(before, '1761800000+51234');
    boot(1761900000); // rebooted; the same pid comes up at the same tick count
    assert.notStrictEqual(readProcTable(root)[0].started, before);
    fs.rmSync(path.join(root, 'stat'));
    assert.strictEqual(readProcTable(root)[0].started, '+51234', 'no boot time: the ticks alone still tell runs apart');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------- shell ready ----

const ready = require(path.join(OUT, 'ready.js'));

test('text waits for the shell to report ready, and gives up after the timeout', async () => {
  const timers = { set: (fn) => ({ fn }), clear(handle) { this.cleared = handle; } };
  let fire;
  const sub = { disposed: false, dispose() { this.disposed = true; } };
  const onReady = (cb) => { fire = cb; return sub; };

  assert.strictEqual(await ready.whenReady(true, onReady, 100, timers), true, 'already ready: no waiting');

  const waiting = ready.whenReady(false, onReady, 100, timers);
  fire();
  assert.strictEqual(await waiting, true);
  assert.ok(sub.disposed, 'the listener is dropped once it fired');
  assert.ok(timers.cleared, 'the timeout is cancelled');

  const sub2 = { disposed: false, dispose() { this.disposed = true; } };
  let handle;
  const slow = { set: (fn) => (handle = { fn }), clear() {} };
  const late = ready.whenReady(false, (cb) => { fire = cb; return sub2; }, 100, slow);
  handle.fn();
  assert.strictEqual(await late, false, 'no report in time: type anyway');
  assert.ok(sub2.disposed);
  fire(); // a report after the timeout changes nothing
});

test('a hand-off may name a development line instead of a ticket, and the terminal gets the matching variable', () => {
  const req = handoff.parseHandoff('cwd=C%3A%2Fw&agent=claude&project=visual-impression');
  assert.strictEqual(req.project, 'visual-impression');
  assert.deepStrictEqual(handoff.handoffEnv(req), { ASSISTANT_HUB_PROJECT: 'visual-impression' });
  assert.deepStrictEqual(handoff.handoffEnv({ cwd: 'C:/w', agent: 'codex', resume: false, task: 'T-abc123' }), { ASSISTANT_HUB_TASK: 'T-abc123' });
  assert.deepStrictEqual(handoff.handoffEnv({ cwd: 'C:/w', agent: 'codex', resume: false }), {});
  assert.strictEqual(handoff.parseHandoff('cwd=x&project=bad%20id'), null);
});

// ---------------------------------------------------------- one record each --
// Found on 2026-10-25: every window reload had doubled the plain shells, and
// the picker ticked them alongside the agents the prompt had counted.

const termRec = (over) => ({
  key: '5320', name: 'powershell', cwd: 'C:\\work\\repo', shellPid: 5320, app: 'shell', session: null,
  title: null, openedAt: '2026-10-20T08:00:00.000Z', lastSeen: '2026-10-20T08:00:00.000Z',
  closedAt: null, lastCommand: null, lastCommandAt: null, ...over,
});
const ixWith = (...terminals) => ({ version: 1, folder: 'C:\\work\\repo', updatedAt: '', terminals });
const NOW = Date.parse('2026-10-25T10:00:00.000Z');

test('REGRESSION -- findRecord: a terminal revived after a reload keeps its record, whatever key it had', () => {
  const ix = ixWith(termRec({ key: '5320:C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', closedAt: '2026-10-25T09:59:00.000Z' }));
  ix.layout = { tabs: [['5320:C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '9']], at: '' };
  const rec = store.findRecord(ix, store.keyForPid(5320), 5320, NOW);
  assert.strictEqual(rec, ix.terminals[0]);
  assert.strictEqual(rec.key, '5320', 'renamed so the next scan finds it directly');
  assert.deepStrictEqual(ix.layout.tabs, [['5320', '9']], 'the remembered arrangement follows the rename');
  assert.strictEqual(ix.terminals.length, 1, 'and no twin is made');
});

test('findRecord: its own key, open or closed moments ago, is the record', () => {
  const open = termRec({ key: '5320' });
  assert.strictEqual(store.findRecord(ixWith(open), '5320', 5320, NOW), open);
  const closed = termRec({ key: '5320', closedAt: '2026-10-25T09:00:00.000Z' });
  assert.strictEqual(store.findRecord(ixWith(closed), '5320', 5320, NOW), closed);
});

// A remote Linux host that rebooted handed the same small pids out again, and a
// fresh bash took over the claude record of the shell that had that pid before,
// so the restore list came up with plain shells ticked as conversations
// (2026-10-30).
test('REGRESSION -- findRecord: the same pid on a shell started at another time is a new terminal', () => {
  const old = termRec({ key: '4242', app: 'claude', session: 'sa', shellStarted: '1761800000+51234', closedAt: '2026-10-25T09:00:00.000Z' });
  const ix = ixWith(old);
  assert.strictEqual(store.findRecord(ix, '4242', 4242, NOW, '1761900000+51234'), undefined);
  assert.strictEqual(old.key, '4242#2026-10-25T09:00:00.000Z', 'its key is moved aside so the new shell can have it');
  assert.ok(store.restorable(ix).includes(old), 'and the conversation it ran is still offered, under its own name');
});

test('findRecord: a record left open by a host that went down is closed when it is set aside', () => {
  const old = termRec({ key: '4242', app: 'claude', shellStarted: 'a', lastSeen: '2026-10-25T08:30:00.000Z' });
  const ix = ixWith(old);
  assert.strictEqual(store.findRecord(ix, '4242', 4242, NOW, 'b'), undefined);
  assert.strictEqual(old.closedAt, '2026-10-25T08:30:00.000Z', 'closed when it was last seen');
  assert.strictEqual(old.key, '4242#2026-10-25T08:30:00.000Z');
});

test('findRecord: the same shell, or a start that one side cannot state, is still the same record', () => {
  const same = termRec({ key: '4242', shellStarted: 'a' });
  assert.strictEqual(store.findRecord(ixWith(same), '4242', 4242, NOW, 'a'), same);
  const unstated = termRec({ key: '4242' });
  assert.strictEqual(store.findRecord(ixWith(unstated), '4242', 4242, NOW, 'a'), unstated, 'a record from before starts were kept');
  const macos = termRec({ key: '4242', shellStarted: 'a' });
  assert.strictEqual(store.findRecord(ixWith(macos), '4242', 4242, NOW, undefined), macos, 'a table that does not say');
  const legacy = termRec({ key: '4242:/bin/bash', shellStarted: 'a', closedAt: '2026-10-25T09:59:00.000Z' });
  assert.strictEqual(store.findRecord(ixWith(legacy), '4242', 4242, NOW, 'b'), undefined, 'the old key form is held to it too');
});

test('findRecord: a pid that last belonged to a terminal closed weeks ago is a new terminal', () => {
  const old = termRec({ key: '5320', app: 'claude', session: 'sa', closedAt: '2026-10-01T08:00:00.000Z' });
  const ix = ixWith(old, termRec({ key: '5320:pwsh', closedAt: '2026-10-02T08:00:00.000Z' }));
  assert.strictEqual(store.findRecord(ix, '5320', 5320, NOW), undefined);
  assert.strictEqual(old.key, '5320#2026-10-01T08:00:00.000Z', 'its key is moved aside so the new terminal can have it');
  assert.ok(store.restorable(ix).includes(old), 'but the conversation it ran is still offered');
});

test('REGRESSION -- isWorthRecording: a resume is never a command to type back, however it arrived', () => {
  for (const cmd of ['claude --resume 2f987752-3676-4c07-b6ee-38a9d79559a2', 'laude --resume 2f987752-3676-4c07-b6ee-38a9d79559a2',
    'odex resume 01a15246-40de-7f31-8d25-f3338f76fd84', 'codex resume 01a15246-40de-7f31-8d25-f3338f76fd84',
    'claude --session-id 2f987752-3676-4c07-b6ee-38a9d79559a2 "hello"']) {
    assert.strictEqual(store.isWorthRecording(cmd), false, cmd);
  }
  assert.strictEqual(store.isWorthRecording('npm test'), true);
  assert.strictEqual(store.isWorthRecording('git log --oneline'), true);
});

test('restorable: a shell whose recorded command is a mangled resume is not offered', () => {
  const ix = ixWith(
    termRec({ key: '1', closedAt: '2026-10-24T08:00:00.000Z', lastCommand: 'laude --resume 2f987752-3676-4c07-b6ee-38a9d79559a2' }),
    termRec({ key: '2', closedAt: '2026-10-24T08:00:00.000Z', lastCommand: 'npm test' }),
    termRec({ key: '3', app: 'claude', session: 'sa', closedAt: '2026-10-24T08:00:00.000Z' }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key).sort(), ['2', '3']);
});

// -------------------------------------------------------- codex seating --
// Found on 2026-10-26: two bare `codex` terminals in one folder swapped
// conversations between scans, and the restore put each back in the other's
// place. The seating is settled for the whole window at once.

const { settleCodexSessions } = require(path.join(OUT, 'resolve.js'));
const { readCodexTail } = require(path.join(OUT, 'preview.js'));

const SEAT_A = '01a15313-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SEAT_B = '01a16871-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const seatRows = (newerFirst) => [
  rollout(SEAT_A, 'C:\\work\\repo', 'vscode', newerFirst ? 2000 : 1000),
  rollout(SEAT_B, 'C:\\work\\repo', 'vscode', newerFirst ? 1000 : 2000),
];

test('settleCodexSessions: two fresh terminals take the two rollouts, newest to the first', () => {
  const seats = settleCodexSessions(
    [{ key: '1', cwd: 'C:\\work\\repo', explicit: null, sticky: null }, { key: '2', cwd: 'C:\\work\\repo', explicit: null, sticky: null }],
    seatRows(true),
  );
  assert.deepStrictEqual([seats.get('1'), seats.get('2')], [SEAT_A, SEAT_B]);
});

test('REGRESSION -- settleCodexSessions: a terminal keeps its seat when the other rollout is written to', () => {
  const seats = settleCodexSessions(
    [{ key: '1', cwd: 'C:\\work\\repo', explicit: null, sticky: SEAT_A }, { key: '2', cwd: 'C:\\work\\repo', explicit: null, sticky: SEAT_B }],
    seatRows(false), // B is now the newest; before, terminal 1 would have taken it
  );
  assert.deepStrictEqual([seats.get('1'), seats.get('2')], [SEAT_A, SEAT_B]);
});

test('settleCodexSessions: the command line outranks a remembered seat, which is then reseated', () => {
  const seats = settleCodexSessions(
    [{ key: '1', cwd: 'C:\\work\\repo', explicit: null, sticky: SEAT_B }, { key: '2', cwd: 'C:\\work\\repo', explicit: SEAT_B, sticky: null }],
    seatRows(true),
  );
  assert.strictEqual(seats.get('2'), SEAT_B, 'resume <id> says so');
  assert.strictEqual(seats.get('1'), SEAT_A, 'the other terminal takes what is left');
});

test('settleCodexSessions: nothing left to seat records nothing rather than a guess', () => {
  const seats = settleCodexSessions(
    [{ key: '1', cwd: 'C:\\work\\repo', explicit: SEAT_A, sticky: null }, { key: '2', cwd: 'C:\\work\\repo', explicit: null, sticky: null }],
    [rollout(SEAT_A, 'C:\\work\\repo', 'vscode', 1000)],
  );
  assert.strictEqual(seats.get('2'), null);
});

// ------------------------------------------------------- codex preview --

const userItem = (text) => ({ timestamp: '2026-10-25T15:44:27.000Z', type: 'response_item',
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });

test('REGRESSION -- readCodexTail: what Codex puts in the user seat is not the prompt', () => {
  const read = readCodexTail([
    userItem('please fix the build'),
    userItem('<environment_context>\n  <current_date>2026-10-26</current_date>\n</environment_context>'),
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'done' }, timestamp: '2026-10-25T16:00:00.000Z' },
  ]);
  assert.strictEqual(read.lastPrompt, 'please fix the build');
  assert.strictEqual(read.lastReply, 'done');
});

test('readCodexTail: a prompt recorded as a user_message event counts too', () => {
  const read = readCodexTail([{ type: 'event_msg', payload: { type: 'user_message', message: 'and now the tests' } }]);
  assert.strictEqual(read.lastPrompt, 'and now the tests');
});

test('REGRESSION -- getPreview: the last prompt is found under megabytes of tool output', () => {
  const home = tempHome();
  withHome(home, () => {
    const t0 = Date.now() - 3600_000;
    const file = writeRollout(home, { named: CONV, sessionId: CONV, cwd: 'C:\\work\\repo', started: t0, modified: t0, prompt: 'the buried prompt', reply: 'old reply' });
    const noise = JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'x'.repeat(64 * 1024) } });
    const lines = [];
    for (let i = 0; i < 12; i++) {
      lines.push(noise); // ~800 KB, past the first window
    }
    lines.push(JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'the newest answer' }, timestamp: new Date().toISOString() }));
    fs.appendFileSync(file, lines.join('\n') + '\n', 'utf8');
    invalidateRolloutCache();
    const p = getPreview('codex', CONV, 'C:\\work\\repo');
    assert.ok(p, 'expected a preview');
    assert.strictEqual(p.lastPrompt, 'the buried prompt');
    assert.strictEqual(p.lastReply, 'the newest answer');
  });
});

// ------------------------------------------------------- shells over SSH --

test('restorable: plain shells at one folder with one command are one row', () => {
  const ix = ixWith(
    termRec({ key: '1', closedAt: '2026-10-24T08:00:00.000Z', lastCommand: 'npm test' }),
    termRec({ key: '2', closedAt: '2026-10-25T08:00:00.000Z', lastCommand: 'npm test' }),
    termRec({ key: '3', closedAt: '2026-10-25T08:00:00.000Z', lastCommand: 'make' }),
    termRec({ key: '4', cwd: '/srv/other', closedAt: '2026-10-25T08:00:00.000Z', lastCommand: 'npm test' }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key).sort(), ['2', '3', '4']);
});

// ------------------------------------------------------------------ focus --

const { parseFocus, pickTerminalKey, focusPending, PENDING_FOCUS_MS } = require(path.join(OUT, 'focus.js'));

test('parseFocus: a conversation, a pid or a name, with the codex prefix tolerated', () => {
  assert.deepStrictEqual(parseFocus('session=6f1d2c3b-4a5e-4f60-9b7c-8d9e0f1a2b3c'), { session: '6f1d2c3b-4a5e-4f60-9b7c-8d9e0f1a2b3c' });
  assert.deepStrictEqual(parseFocus('session=codex%3A01a15246-40de-7f31-8d25-f3338f76fd84&cwd=C%3A%2Fwork%2Fproj'), {
    session: '01a15246-40de-7f31-8d25-f3338f76fd84',
    cwd: 'C:/work/proj',
  });
  assert.deepStrictEqual(parseFocus('pid=4242&name=Claude%20Code'), { pid: 4242, name: 'Claude Code' });
});

test('parseFocus: a link that names nothing, or names it badly, is nothing', () => {
  assert.strictEqual(parseFocus(''), null);
  assert.strictEqual(parseFocus('cwd=C%3A%2Fwork'), null);
  assert.strictEqual(parseFocus('session=not%20an%20id%21'), null);
  assert.strictEqual(parseFocus('pid=abc'), null);
  assert.strictEqual(parseFocus('name=' + encodeURIComponent('x'.repeat(81))), null);
  assert.strictEqual(parseFocus('name=a%0Ab'), null, 'no control characters in a name');
});

test('pickTerminalKey: the conversation wins, then the pid, then a name that only one terminal carries', () => {
  const rec = (key, over) => ({
    key, name: 'powershell', cwd: 'C:/work', shellPid: Number(key), app: 'claude', session: null, title: null,
    openedAt: 't', lastSeen: 't', closedAt: null, lastCommand: null, lastCommandAt: null, ...over,
  });
  const records = [
    rec('100', { session: 's-one', name: 'alpha' }),
    rec('200', { session: 's-two', name: 'beta' }),
    rec('300', { session: 's-three', name: 'beta' }),
    rec('400', { session: 's-gone', name: 'gone', closedAt: 't' }),
  ];
  const open = new Set(['100', '200', '300']);
  assert.strictEqual(pickTerminalKey(records, open, { session: 's-two' }), '200');
  assert.strictEqual(pickTerminalKey(records, open, { session: 's-nope', pid: 300 }), '300', 'no such conversation: the pid');
  assert.strictEqual(pickTerminalKey(records, open, { name: 'alpha' }), '100');
  assert.strictEqual(pickTerminalKey(records, open, { name: 'beta' }), null, 'two terminals called beta: no guess');
  assert.strictEqual(pickTerminalKey(records, open, { session: 's-gone' }), null, 'a closed record is not a terminal to show');
  assert.strictEqual(pickTerminalKey(records, new Set(['100']), { session: 's-two' }), null, 'recorded but not open in this window');
});

test('focusPending: fresh and for this folder (or for any), never stale', () => {
  const now = 1000000;
  const req = { session: 's-one', cwd: 'C:/work/proj', at: now - 1000 };
  assert.deepStrictEqual(focusPending(req, 'C:/work/proj', now), { session: 's-one', cwd: 'C:/work/proj' });
  // Either separator names one folder on Windows only; elsewhere a backslash is a character in the
  // name (this assertion ran unconditionally and failed on the Linux and macOS CI runners, 2026-10-29).
  if (process.platform === 'win32') {
    assert.deepStrictEqual(focusPending(req, 'C:\\work\\proj', now), { session: 's-one', cwd: 'C:/work/proj' }, 'either separator');
  } else {
    assert.strictEqual(focusPending(req, 'C:\\work\\proj', now), null, 'a backslash is not a separator off Windows');
  }
  assert.strictEqual(focusPending(req, 'C:/work/other', now), null, 'another window: not for it');
  assert.deepStrictEqual(focusPending({ session: 's-one', at: now - 1000 }, 'C:/anything', now), { session: 's-one' }, 'no folder named: every window tries');
  assert.strictEqual(focusPending(req, 'C:/work/proj', now + PENDING_FOCUS_MS + 1), null, 'stale');
  assert.strictEqual(focusPending(undefined, 'C:/work/proj', now), null);
});

// ------------------------------------------------------------ picker rows --

const { choiceText } = require(path.join(OUT, 'choice.js'));

function agentRec(over) {
  return { key: 'k', name: 'powershell', app: 'codex', session: '01a16871-aaaa', title: null, cwd: 'C:/p', lastCommand: null, ...over };
}

test('REGRESSION -- picker: a conversation whose log is gone is listed unticked, not as "powershell"', () => {
  const row = choiceText(agentRec(), null, true);
  assert.strictEqual(row.picked, false);
  assert.match(row.title, /^Codex conversation 01a16871/);
  assert.match(row.detail, /not found on this machine/);
});

test('picker: an untitled conversation that still exists is ticked and named by its log', () => {
  const preview = { title: '測試雲端容器執行主流程', lastPrompt: 'run it', lastReply: null, when: null, log: 'x' };
  const row = choiceText(agentRec(), preview, true);
  assert.strictEqual(row.picked, true);
  assert.strictEqual(row.title, '測試雲端容器執行主流程');
  assert.strictEqual(row.detail, '> run it');
});

test('picker: a conversation with no title anywhere never borrows the shell name', () => {
  const preview = { title: null, lastPrompt: null, lastReply: null, when: null, log: 'x' };
  for (const name of ['powershell', 'bash', 'zsh', 'pwsh', '', 'claude']) {
    const row = choiceText(agentRec({ app: 'claude', name, session: '0d0936a0-bbbb' }), preview, true);
    assert.strictEqual(row.title, 'Claude conversation 0d0936a0', name);
    assert.strictEqual(row.picked, true);
  }
  const named = choiceText(agentRec({ name: '✳ 新手機能否裝app' }), preview, true);
  assert.strictEqual(named.title, '✳ 新手機能否裝app');
});

test('picker: with previews turned off nothing can be judged missing, so conversations stay ticked', () => {
  assert.strictEqual(choiceText(agentRec(), null, false).picked, true);
});

test('picker: plain shells are never ticked and show their command', () => {
  const row = choiceText(agentRec({ app: 'shell', session: null, name: 'bash', lastCommand: 'npm run dev' }), null, true);
  assert.strictEqual(row.picked, false);
  assert.strictEqual(row.detail, '$ npm run dev');
});

// --------------------------------------------------------- antigravity cli --
//
// Log lines below are the shapes read from a real ~/.gemini/antigravity-cli/log
// (agy 1.4.12, Windows, 2026-11): the head names the pid, a sent message names
// the conversation, a conversation resumed and not yet spoken to is only
// mentioned.

const { agyLogPid, agyLogConversation, findAgyLog, resolveAgySession } = require(path.join(OUT, 'resolve.js'));
const { conversationExists } = require(path.join(OUT, 'preview.js'));
const { noSessionNote } = require(path.join(OUT, 'choice.js'));

const AGY_A = '046c6a10-51bc-439a-b2ca-57d3dec2619c';
const AGY_B = 'd7599797-9dff-4093-b63b-ceb5aed99bf2';
const AGY_SUB = '29115d10-9f35-454f-ae3f-215a49a4eefc';

function agyHead(pid) {
  return `I1110 23:09:06.661831      21 server.go:1897] Starting language server process with pid ${pid}\n` +
    'I1110 23:09:06.715804      21 server.go:1953] Language server version: 1.4.12\n';
}

function agyLogDir(home, logs) {
  const dir = path.join(home, '.gemini', 'antigravity-cli', 'log');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(logs)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('agy: the head of a log names the process it belongs to', () => {
  assert.strictEqual(agyLogPid(agyHead(1880)), 1880);
  assert.strictEqual(agyLogPid('I1110 23:09:06.7 21 server.go:1953] Language server version: 1.4.12\n'), 0);
  assert.strictEqual(agyLogPid(''), 0);
});

test('agy: a log is about the conversation the owner last wrote to, not the last one mentioned', () => {
  const text =
    `I1 1 server.go:1241] Created conversation ${AGY_A} (backend=BACKEND_TYPE_UNSPECIFIED)\n` +
    `I1 1 server.go:1833] Sending user message to conversation ${AGY_A} (items=1, media=0)\n` +
    `I1 1 conversation_manager.go:903] Forwarding user message to conversation ${AGY_A} (items=1, media=0)\n` +
    `I1 1 server.go:1241] Created conversation ${AGY_SUB} (backend=BACKEND_TYPE_UNSPECIFIED)\n` +
    `I1 1 manager.go:1017] Full redraw completed (RerenderAll) for conversation ${AGY_SUB} \n`;
  assert.strictEqual(agyLogConversation(text), AGY_A, 'a subagent conversation is created and mentioned, never written to by the owner');
  // Resumed and not spoken to yet: only mentioned.
  assert.strictEqual(agyLogConversation(`I1 1 server.go:3316] GetConversationDetail: found conversation ${AGY_B} (active=false)\n`), AGY_B);
  assert.strictEqual(agyLogConversation(`I1 1 session.go:201] Print mode: conversation=${AGY_B}, sending message\n`), AGY_B);
  // Started and given nothing: no conversation, and none is made up.
  assert.strictEqual(agyLogConversation(agyHead(1880) + 'I1 1 server.go:3063] ListConversations returning 4 summaries\n'), null);
});

test('agy: the terminal is tied to the log whose head names its process', () => {
  withHome(tempHome(), () => {
    const dir = agyLogDir(os.homedir(), {
      'cli-20261031_150834.log': agyHead(1880) + `I1 1 server.go:1833] Sending user message to conversation ${AGY_B} (items=1)\n`,
      'cli-20261101_005441.log': agyHead(22112) + `I1 1 server.go:1833] Sending user message to conversation ${AGY_SUB} (items=1)\n`,
      // The pid came round again: the log started last is the process running now.
      'cli-20261110_230906.log': agyHead(1880) + `I1 1 server.go:1833] Sending user message to conversation ${AGY_A} (items=1)\n`,
      'notes.txt': agyHead(1880),
    });
    assert.strictEqual(path.basename(findAgyLog(new Set([1880]), dir)), 'cli-20261110_230906.log');
    assert.strictEqual(resolveAgySession('agy', new Set([1880]), dir), AGY_A);
    assert.strictEqual(resolveAgySession('agy', new Set([22112]), dir), AGY_SUB);
    // The server may be a child of agy: any pid of the agent's own tree will do.
    assert.strictEqual(resolveAgySession('agy', new Set([4242, 22112]), dir), AGY_SUB);
    // No log of this process: nothing, rather than the newest conversation there is.
    assert.strictEqual(resolveAgySession('agy', new Set([999]), dir), null);
    assert.strictEqual(resolveAgySession('agy', new Set([999]), path.join(dir, 'missing')), null);
    // Default location is under the home directory.
    assert.strictEqual(resolveAgySession('/usr/local/bin/agy', new Set([22112])), AGY_SUB);
  });
});

test('agy: a conversation named on the command line is not up for discussion', () => {
  withHome(tempHome(), () => {
    const dir = agyLogDir(os.homedir(), {
      'cli-20261110_230906.log': agyHead(1880) + `I1 1 server.go:1833] Sending user message to conversation ${AGY_A} (items=1)\n`,
    });
    const pids = new Set([1880]);
    assert.strictEqual(resolveAgySession(`"C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe" --conversation ${AGY_B}`, pids, dir), AGY_B);
    assert.strictEqual(resolveAgySession(`agy --model x --conversation=${AGY_B.toUpperCase()}`, pids, dir), AGY_B);
    assert.strictEqual(resolveAgySession(`agy --conversation '${AGY_B}'`, pids, dir), AGY_B);
    // Another flag's uuid is not a conversation.
    assert.strictEqual(resolveAgySession(`agy --project ${AGY_B}`, pids, dir), AGY_A);
  });
});

test('agy: a restored terminal runs agy on the conversation, or continues the folder when none was learned', () => {
  assert.strictEqual(handoff.resumeCommand('agy', AGY_A, 'powershell', false), `agy --conversation ${AGY_A}`);
  assert.strictEqual(handoff.resumeCommand('agy', undefined, 'posix', false), 'agy -c');
  assert.strictEqual(handoff.resumeCommand('agy', AGY_A, 'posix'), `agy --conversation ${AGY_A}` + handoff.resetAfter('posix'));
  // The other two are as they were.
  assert.strictEqual(handoff.resumeCommand('claude', 'abc12345-1', 'posix', false), 'claude --resume abc12345-1');
  assert.strictEqual(handoff.resumeCommand('codex', 'abc12345', 'cmd', false), 'codex resume abc12345');
});

test('agy: the picker shows the last prompt and leaves a deleted conversation unticked', () => {
  withHome(tempHome(), () => {
    const root = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(root, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(root, 'conversations', `${AGY_A}.db`), 'sqlite');
    const line = (o) => JSON.stringify(o) + '\n';
    fs.writeFileSync(
      path.join(root, 'history.jsonl'),
      line({ display: 'padding so the first line may be dropped', timestamp: 1, workspace: 'C:\\w', conversationId: AGY_B }) +
        line({ display: '幫我整理 README', timestamp: 1794327000000, workspace: 'C:\\w', conversationId: AGY_A }) +
        line({ display: 'something for another conversation', timestamp: 1794327500000, workspace: 'C:\\w', conversationId: AGY_B }) +
        line({ display: '/model', timestamp: 1794327627312, workspace: 'C:\\w', conversationId: AGY_A, type: 'slash_command' }),
    );
    const p = getPreview('agy', AGY_A, 'C:/w');
    assert.strictEqual(p.lastPrompt, '幫我整理 README', 'a slash command does not replace what the owner asked for');
    assert.strictEqual(p.when, new Date(1794327000000).toISOString());
    assert.strictEqual(p.title, null);
    assert.strictEqual(conversationExists('agy', AGY_A, 'C:/w'), true);
    assert.strictEqual(conversationExists('agy', AGY_B, 'C:/w'), false, 'agy removes the file with the conversation');
    assert.strictEqual(conversationExists('agy', null, 'C:/w'), true, 'nothing to look for: agy -c');
    assert.strictEqual(getPreview('agy', AGY_B, 'C:/w'), null);

    const row = choiceText(agentRec({ app: 'agy', name: 'agy', session: AGY_A }), p, true);
    assert.deepStrictEqual(row, { title: 'Antigravity conversation 046c6a10', detail: '> 幫我整理 README', picked: true });
    const gone = choiceText(agentRec({ app: 'agy', name: 'agy', session: AGY_B }), null, true);
    assert.strictEqual(gone.picked, false);
    const bare = choiceText(agentRec({ app: 'agy', name: 'agy', session: null }), null, true);
    assert.strictEqual(bare.picked, true);
    assert.strictEqual(bare.detail, noSessionNote('agy'));
    assert.match(bare.detail, /continues agy's newest conversation in this folder/);
    assert.match(noSessionNote('codex'), /codex's own picker/);
  });
});

test('agy: a conversation with only a slash command still shows it', () => {
  withHome(tempHome(), () => {
    const root = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(root, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(root, 'conversations', `${AGY_A}.db`), 'sqlite');
    fs.writeFileSync(path.join(root, 'history.jsonl'), JSON.stringify({ display: '/model', timestamp: 5, conversationId: AGY_A, type: 'slash_command' }) + '\n');
    assert.strictEqual(getPreview('agy', AGY_A, '').lastPrompt, '/model');
  });
  // No history file at all: the conversation is still there to restore.
  withHome(tempHome(), () => {
    const root = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(root, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(root, 'conversations', `${AGY_A}.db`), 'sqlite');
    const p = getPreview('agy', AGY_A, '');
    assert.strictEqual(p.lastPrompt, null);
    assert.ok(p.when, 'the file time stands in');
  });
});

test('agy: reads the last planner reply from brain/<id>/.system_generated/logs/transcript.jsonl', () => {
  withHome(tempHome(), () => {
    const root = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(root, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(root, 'conversations', `${AGY_A}.db`), 'sqlite');
    const logDir = path.join(root, 'brain', AGY_A, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const line = (o) => JSON.stringify(o) + '\n';
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      line({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-17T02:00:00Z', content: 'hi' }) +
        line({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-17T02:01:00Z', content: 'Intro\n<truncated 256 bytes>\nConclusion' }) +
        line({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-17T02:02:00Z', tool_calls: [{ name: 'read_file' }] }),
    );
    const p = getPreview('agy', AGY_A, 'C:/w');
    assert.strictEqual(p.lastReply, 'Intro … Conclusion');
    assert.strictEqual(p.when, '2026-11-17T02:01:00Z');
  });
});

test('agy: the focus link takes an agy: key the way it takes a codex: one', () => {
  assert.deepStrictEqual(parseFocus('session=agy%3A' + AGY_A), { session: AGY_A });
  assert.strictEqual(parseFocus('session=other%3A' + AGY_A), null);
});

// ------------------------------------------ remote & layout reliability ----

test('REGRESSION -- layoutToken & resolveLayoutTabs: remembered tabs survive shell pid changes across reopens', () => {
  const terminals = [
    rec({ key: '100', session: 'sa', closedAt: '2026-11-20T08:00:00.000Z' }),
    rec({ key: '101', session: 'sb', closedAt: '2026-11-20T08:00:00.000Z' }),
    rec({ key: '102', session: null, app: 'shell', lastCommand: 'npm run dev', closedAt: '2026-11-20T08:00:00.000Z' }),
    // Reopened later under fresh pids (e.g. reused terminals or after remote restart):
    rec({ key: '200', session: 'sa', closedAt: '2026-11-21T08:00:00.000Z' }),
    rec({ key: '201', session: 'sb', closedAt: '2026-11-21T08:00:00.000Z' }),
  ];
  // Legacy pid-keyed layout upgrades cleanly to stable `s:<session>` tokens.
  const tabs = store.resolveLayoutTabs([['100', '101'], ['102']], terminals);
  assert.deepStrictEqual(tabs, [['s:sa', 's:sb'], ['102']]);

  // Duplicate references to the same session across old and fresh tabs keep the first (newest) seat.
  assert.deepStrictEqual(
    store.resolveLayoutTabs([['s:sa', 's:sb'], ['100', '102']], terminals),
    [['s:sa', 's:sb'], ['102']],
  );

  // Restoring the newer records (keys 200, 201) matches the original tab by session token.
  const picked = [terminals[4], terminals[3]]; // reversed picker order
  const { order, plan } = store.planByLayout(picked.map((r) => store.layoutToken(r)), tabs, 0);
  assert.deepStrictEqual(order, [1, 0], 'remembered order wins over picker order');
  assert.deepStrictEqual(plan, [TAB, splitOf(0)], 'both conversations still share one tab');
  assert.ok(store.knownLayoutTokens(terminals).has('s:sa'));
  assert.ok(store.knownLayoutTokens(terminals).has('102'));
});

test('REGRESSION -- planByLayout: a stray spare shell never shatters a remembered multi-pane tab', () => {
  // Tunnel / Remote SSH often opens with 1 default empty shell (`spares = 1`).
  // A remembered 3-pane tab must be built intact rather than split into 1 reuse + 2 new.
  const r1 = store.planByLayout(['s:a', 's:b', 's:c'], [['s:a', 's:b', 's:c']], 1);
  assert.deepStrictEqual(r1.order, [0, 1, 2]);
  assert.deepStrictEqual(r1.plan, [TAB, splitOf(0), splitOf(1)]);

  // Two remembered 2-pane tabs with 1 spare shell: neither tab is torn apart.
  const r2 = store.planByLayout(['s:a', 's:b', 's:c', 's:d'], [['s:a', 's:b'], ['s:c', 's:d']], 1);
  assert.deepStrictEqual(r2.plan, [TAB, splitOf(0), TAB, splitOf(2)]);

  // A remembered single-pane tab CAN cleanly reuse the spare without breaking the multi-pane tab.
  const r3 = store.planByLayout(['s:a', 's:b', 's:c'], [['s:a', 's:b'], ['s:c']], 1);
  assert.deepStrictEqual(r3.order, [0, 1, 2]);
  assert.deepStrictEqual(r3.plan, [TAB, splitOf(0), REUSE]);

  // When enough revived shells cover EVERY chosen conversation, reuse all of them in layout order.
  const r4 = store.planByLayout(['s:c', 's:a', 's:d', 's:b'], [['s:a', 's:b'], ['s:c', 's:d']], 4);
  assert.deepStrictEqual(r4.order, [1, 3, 0, 2]);
  assert.deepStrictEqual(r4.plan, [REUSE, REUSE, REUSE, REUSE]);
});

test('restorable: within a close batch, recorded window order outranks historical array position', () => {
  const ix = ixOf(
    rec({ key: 'old-first', session: 's1', order: 2, closedAt: '2026-11-20T10:00:00.100Z' }),
    rec({ key: 'old-second', session: 's2', order: 0, closedAt: '2026-11-20T10:00:00.200Z' }),
    rec({ key: 'old-third', session: 's3', order: 1, closedAt: '2026-11-20T10:00:00.150Z' }),
  );
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.key), ['old-second', 'old-third', 'old-first']);
});

test('isShellIdle: ignores benign console/prompt helpers, flags any user command', () => {
  const idlePosix = [
    { pid: 100, ppid: 1, name: '-zsh', commandLine: '-zsh' },
    { pid: 101, ppid: 100, name: 'gitstatusd-linux-x86_64', commandLine: 'gitstatusd-linux-x86_64' },
  ];
  assert.strictEqual(isShellIdle(idlePosix, 100), true);

  const idleWin = [
    { pid: 200, ppid: 1, name: 'powershell.exe', commandLine: 'powershell.exe' },
    { pid: 201, ppid: 200, name: 'conhost.exe', commandLine: 'conhost.exe' },
    { pid: 202, ppid: 200, name: 'OpenConsole.exe', commandLine: 'OpenConsole.exe' },
  ];
  assert.strictEqual(isShellIdle(idleWin, 200), true);

  const busy = [
    { pid: 300, ppid: 1, name: 'bash', commandLine: '/bin/bash' },
    { pid: 301, ppid: 300, name: 'python3', commandLine: 'python3 train.py' },
  ];
  assert.strictEqual(isShellIdle(busy, 300), false);
});

test('isShellAlive: matches pid + start time when known, and shell name otherwise', () => {
  const procs = [
    { pid: 100, ppid: 1, name: 'bash', commandLine: '/bin/bash', started: '1000+50' },
    { pid: 200, ppid: 1, name: 'xonsh', commandLine: 'xonsh', started: '1000+60' },
    { pid: 300, ppid: 1, name: '-zsh', commandLine: '-zsh' },
    { pid: 400, ppid: 1, name: 'Spotlight', commandLine: '/System/Library/CoreServices/Spotlight' },
  ];
  assert.strictEqual(isShellAlive(procs, 100, '1000+50'), true);
  assert.strictEqual(isShellAlive(procs, 100, '999+50'), false, 'different boot/start means recycled pid');
  assert.strictEqual(isShellAlive(procs, 200, '1000+60'), true, 'exact start time works for any custom shell');
  assert.strictEqual(isShellAlive(procs, 300, null), true, 'macOS login shell with no start time');
  assert.strictEqual(isShellAlive(procs, 400, null), false, 'unrelated app on a recycled pid');
  assert.strictEqual(isShellAlive(procs, 999, null), false);
  assert.strictEqual(isShellAlive([], 100, '1000+50'), false);
});

test('closeDeadRecords: preserves live shells in other windows, hub records, and open terminals', () => {
  const ix = ixOf(
    rec({ key: '10', shellPid: 10, lastSeen: '2026-11-20T08:00:00.000Z' }), // open in this window
    rec({ key: '20', shellPid: 20, lastSeen: '2026-11-20T08:00:00.000Z' }), // alive in another window
    rec({ key: '30', shellPid: 30, lastSeen: '2026-11-20T08:00:00.000Z' }), // dead from previous run
    rec({ key: '40', shellPid: 40, lastSeen: '2026-11-20T08:00:00.000Z' }), // owned by this window, now gone
    rec({ key: 'hub:s9', shellPid: null, source: 'hub', lastSeen: '2026-11-20T08:00:00.000Z' }),
  );
  const touched = store.closeDeadRecords(
    ix,
    new Set(['10']),
    (t) => t.shellPid === 20 || t.shellPid === 40,
    new Set(['10', '40']),
    '2026-11-20T09:00:00.000Z',
  );
  assert.strictEqual(touched, true);
  assert.strictEqual(ix.terminals[0].closedAt, null, 'open in this window');
  assert.strictEqual(ix.terminals[1].closedAt, null, 'still alive in another window');
  assert.strictEqual(ix.terminals[2].closedAt, '2026-11-20T08:00:00.000Z', 'dead record stamped with lastSeen');
  assert.strictEqual(ix.terminals[3].closedAt, '2026-11-20T09:00:00.000Z', 'owned terminal that disappeared closes now');
  assert.strictEqual(ix.terminals[4].closedAt, null, 'hub records are never closed by VS Code');
});

test('waitQuiet: waits out reconnecting terminals until quiet, capped at maxMs', async () => {
  const scheduled = [];
  const timers = {
    set(fn, ms) {
      const h = { fn, ms, cleared: false };
      scheduled.push(h);
      return h;
    },
    clear(h) {
      if (h) {
        h.cleared = true;
      }
    },
  };
  let fire;
  const sub = { disposed: false, dispose() { this.disposed = true; } };
  const p = ready.waitQuiet((cb) => { fire = cb; return sub; }, 1500, 600, 5000, timers);
  assert.strictEqual(scheduled.length, 2, 'cap timer + initial idle timer');
  assert.strictEqual(scheduled[0].ms, 5000);
  assert.strictEqual(scheduled[1].ms, 1500);

  // Activity arrives before initialMs: resets idle timer to quietMs (600).
  fire();
  assert.strictEqual(scheduled[1].cleared, true);
  assert.strictEqual(scheduled[2].ms, 600);

  // Quiet period expires: resolves cleanly and disposes listener + cap timer.
  scheduled[2].fn();
  await p;
  assert.strictEqual(sub.disposed, true);
  assert.strictEqual(scheduled[0].cleared, true);
});

test('REGRESSION -- a process older than the parent it names is not that parent\'s child (Windows pid reuse)', () => {
  const procs = require('../out/procs');
  const table = [
    { pid: 500, ppid: 1, name: 'powershell.exe', commandLine: 'powershell.exe', started: '134000000200000000' },
    { pid: 600, ppid: 500, name: 'claude.exe', commandLine: 'claude --resume x', started: '134000000300000000' },
    // an orphan of the shell that had pid 500 before this one
    { pid: 700, ppid: 500, name: 'claude.exe', commandLine: 'claude', started: '134000000100000000' },
    { pid: 800, ppid: 500, name: 'node.exe', commandLine: 'node', started: undefined },
  ];
  assert.deepStrictEqual(procs.descendants(table, 500).map((p) => p.pid), [600, 800]);
  assert.strictEqual(procs.startedBefore({ started: '5+100' }, { started: '5+200' }), true);
  assert.strictEqual(procs.startedBefore({ started: '5+100' }, { started: '6+200' }), false, 'another boot: not comparable');
  assert.strictEqual(procs.startedBefore({ started: undefined }, { started: '5+200' }), false);
});

test('REGRESSION -- a session record older than the process holding its pid is a dead Claude\'s', () => {
  const resolve = require('../out/resolve');
  const filetime = (ms) => String((ms + 11644473600000) * 10000);
  const born = Date.UTC(2026, 10, 26, 12, 0, 0);
  assert.strictEqual(resolve.recordPredates(born + 800, filetime(born)), false, 'written just after its own start');
  assert.strictEqual(resolve.recordPredates(born - 3600_000, filetime(born)), true, 'an hour older than the process');
  assert.strictEqual(resolve.recordPredates(born - 3600_000, undefined), false, 'no start time: taken at its word');
  assert.strictEqual(resolve.recordPredates(born - 3600_000, '1795000000+1234'), false, 'not a wall clock');
  assert.strictEqual(resolve.recordPredates(undefined, filetime(born)), false);
});

test('inheritedSessionEnv: only a server born inside a Claude Code session has anything to scrub', () => {
  assert.deepStrictEqual(handoff.inheritedSessionEnv({ CLAUDE_CONFIG_DIR: 'x', CLAUDE_CODE_ENTRYPOINT: 'cli' }), []);
  assert.deepStrictEqual(
    handoff.inheritedSessionEnv({ CLAUDE_CODE_CHILD_SESSION: '1', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: 'x', CLAUDE_CODE_USE_BEDROCK: '1' }).sort(),
    ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION'],
  );
});

test('REGRESSION -- restorable: a closed record whose shell is still running is not offered', () => {
  const at = '2026-12-01T10:00:00.000Z';
  const ix = {
    terminals: [
      { key: '10', app: 'claude', session: 'aaaa', cwd: 'C:\\p', closedAt: at, shellPid: 10, shellStarted: '1' },
      { key: '11', app: 'claude', session: 'bbbb', cwd: 'C:\\p', closedAt: at, shellPid: 11, shellStarted: '2' },
    ],
  };
  const alive = (t) => t.shellPid === 10;
  assert.deepStrictEqual(store.restorable(ix, new Set(), new Set(), alive).map((t) => t.session), ['bbbb']);
  // ...nor one that is running somewhere else on the machine
  assert.deepStrictEqual(store.restorable(ix, new Set(), new Set(['bbbb'])).map((t) => t.session), ['aaaa']);
});

test('REGRESSION -- restorable: agents whose conversation was never learned are one row per agent and folder', () => {
  const rec = (key, app, cwd, closedAt) => ({ key, app, session: null, cwd, closedAt });
  const ix = {
    terminals: [
      rec('1', 'claude', 'C:\\p', '2026-12-01T10:00:00.000Z'),
      rec('2', 'claude', 'c:\\p\\', '2026-12-01T10:00:01.000Z'),
      rec('3', 'claude', 'C:\\p', '2026-11-29T10:00:00.000Z'),
      rec('4', 'codex', 'C:\\p', '2026-12-01T10:00:02.000Z'),
    ],
  };
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.app).sort(), ['claude', 'codex']);
});

test('REGRESSION -- a conversation the agent refused to resume is listed unticked from then on', () => {
  assert.strictEqual(handoff.resumeRefused('No conversation found with session ID: 8da8b511-8c9b-4890-8c39-33603b6d1110\r\n'), true);
  assert.strictEqual(handoff.resumeRefused('Welcome back'), false);
  const ix = { terminals: [{ key: '1', session: 'aaaa' }, { key: '2', session: 'aaaa' }, { key: '3', session: 'bbbb' }] };
  assert.strictEqual(store.markResumeFailed(ix, 'aaaa', 'T'), true);
  assert.deepStrictEqual(ix.terminals.map((t) => t.resumeFailedAt), ['T', 'T', undefined]);
  assert.strictEqual(store.markResumeFailed(ix, 'aaaa', 'T'), false, 'nothing new to write');
  const { choiceText } = require(path.join(OUT, 'choice.js'));
  const row = choiceText({ app: 'claude', name: 'x', session: 'aaaa', resumeFailedAt: 'T' }, { title: 't', lastPrompt: 'p' }, true);
  assert.strictEqual(row.picked, false);
  assert.match(row.detail, /could not be resumed/);
});

test('liveClaudeSessions: the conversations of Claude processes that are running, and no dead ones', () => {
  const resolve = require(path.join(OUT, 'resolve.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-sessions-'));
  const filetime = (ms) => String((ms + 11644473600000) * 10000);
  const born = Date.UTC(2026, 11, 1, 12, 0, 0);
  fs.writeFileSync(path.join(dir, '100.json'), JSON.stringify({ pid: 100, sessionId: 'live', startedAt: born + 500 }));
  fs.writeFileSync(path.join(dir, '200.json'), JSON.stringify({ pid: 200, sessionId: 'dead-no-process', startedAt: born }));
  fs.writeFileSync(path.join(dir, '300.json'), JSON.stringify({ pid: 300, sessionId: 'pid-now-something-else', startedAt: born }));
  fs.writeFileSync(path.join(dir, '400.json'), JSON.stringify({ pid: 400, sessionId: 'older-than-the-process', startedAt: born - 3600_000 }));
  fs.writeFileSync(path.join(dir, '100.abc.key'), 'x');
  const procs = [
    { pid: 100, ppid: 1, name: 'claude.exe', commandLine: 'claude', started: filetime(born) },
    { pid: 300, ppid: 1, name: 'chrome.exe', commandLine: 'chrome', started: filetime(born) },
    { pid: 400, ppid: 1, name: 'claude.exe', commandLine: 'claude', started: filetime(born) },
  ];
  assert.deepStrictEqual([...resolve.liveClaudeSessions(procs, dir)], ['live']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('openAtLastClose: only what was open when the previous window went away is ticked', () => {
  const { lastActivity, openAtLastClose } = require(path.join(OUT, 'store.js'));
  const end = '2026-12-03T08:00:00.000Z';
  const rec = (o) => ({ key: 'k', app: 'claude', session: 's', lastSeen: end, closedAt: end, ...o });
  const ix = {
    terminals: [
      rec({ closedAt: '2026-11-30T08:00:00.000Z', lastSeen: '2026-11-30T08:00:00.000Z' }),
      rec({ closedAt: end }),
      // still running on the host: seen by the last scan, never closed
      rec({ closedAt: null, lastSeen: '2026-12-03T07:59:30.000Z' }),
      // another tool's record does not say when this window was last alive
      rec({ source: 'hub', closedAt: null, lastSeen: '2026-12-03T09:00:00.000Z' }),
    ],
  };
  const ended = lastActivity(ix);
  assert.strictEqual(ended, Date.parse(end));
  assert.strictEqual(openAtLastClose(rec({ closedAt: end }), ended), true);
  // a host that went down stamps each record with the last scan that saw it
  assert.strictEqual(openAtLastClose(rec({ closedAt: '2026-12-03T07:59:15.000Z' }), ended), true);
  assert.strictEqual(openAtLastClose(rec({ closedAt: '2026-11-30T08:00:00.000Z' }), ended), false);
  assert.strictEqual(openAtLastClose(rec({ closedAt: end, closedByUser: true }), ended), false);
  // every terminal of the last window is still alive: nothing older gets ticked in their place
  const alive = lastActivity({ terminals: [rec({ closedAt: null }), rec({ closedAt: '2026-11-30T08:00:00.000Z' })] });
  assert.strictEqual(openAtLastClose(rec({ closedAt: '2026-11-30T08:00:00.000Z' }), alive), false);
  assert.strictEqual(lastActivity({ terminals: [] }), undefined);
  assert.strictEqual(openAtLastClose(rec({}), undefined), true);
});

test('restorable: conversations open in another window are all offered, ahead of closed history', () => {
  const old = '2026-12-01T10:00:00.000Z';
  const ix = {
    terminals: [
      { key: '1', app: 'claude', session: 'old1', cwd: 'C:\\p', closedAt: old, shellPid: 1 },
      { key: '20', app: 'agy', session: 'agyB', cwd: 'C:\\p', closedAt: null, shellPid: 20, order: 1 },
      { key: '21', app: 'agy', session: 'agyA', cwd: 'C:\\p', closedAt: null, shellPid: 21, order: 0 },
      { key: '22', app: 'claude', session: 'cl1', cwd: 'C:\\p', closedAt: null, shellPid: 22, order: 2 },
      { key: '23', app: 'shell', session: null, cwd: 'C:\\p', closedAt: null, shellPid: 23, lastCommand: 'npm test' },
      // an older, closed record of a conversation that is open over there: one row, the open one
      { key: '2', app: 'claude', session: 'cl1', cwd: 'C:\\p', closedAt: old, shellPid: 2 },
    ],
  };
  const elsewhere = (t) => t.shellPid >= 20;
  // without proof that another window holds them, nothing changes
  assert.deepStrictEqual(store.restorable(ix).map((t) => t.session), ['old1']);
  // a live Claude on the machine does not hide the row for the window that is running it
  const rows = store.restorable(ix, new Set(), new Set(['cl1']), () => false, elsewhere);
  assert.deepStrictEqual(rows.map((t) => t.key), ['21', '20', '22', '1']);
});

test('splitOffer: while another window has conversations open, closed history waits behind them', () => {
  const old = '2026-12-01T10:00:00.000Z';
  const ix = {
    terminals: [
      { key: '1', app: 'claude', session: 'old1', cwd: 'C:\\p', closedAt: old, shellPid: 1 },
      { key: '2', app: 'codex', session: 'old2', cwd: 'C:\\p', closedAt: old, shellPid: 2 },
      { key: '20', app: 'agy', session: 'agyA', cwd: 'C:\\p', closedAt: null, shellPid: 20, window: 'local' },
      { key: '21', app: 'claude', session: 'cl1', cwd: 'C:\\p', closedAt: null, shellPid: 21, window: 'tunnel' },
    ],
  };
  const rows = store.restorable(ix, new Set(), new Set(), () => false, (t) => t.shellPid >= 20);
  const { shown, older } = store.splitOffer(rows);
  assert.deepStrictEqual(shown.map((t) => t.key), ['20', '21'], 'only what is open over there is listed at first');
  assert.deepStrictEqual(older.map((t) => t.key).sort(), ['1', '2'], 'and the history is one step away, none of it lost');
  // a window reopened with nothing open elsewhere lists its history as it always did
  const reopened = store.restorable(ix);
  assert.deepStrictEqual(store.splitOffer(reopened), { shown: reopened, older: [] });
  assert.deepStrictEqual(store.splitOffer([]), { shown: [], older: [] });
});

test('openWhere: an open conversation says which kind of window holds it', () => {
  const { openWhere } = require(path.join(OUT, 'choice.js'));
  assert.strictEqual(openWhere('local'), "open in the machine's own window now");
  assert.strictEqual(openWhere('tunnel'), 'open in a remote window now (tunnel)');
  assert.strictEqual(openWhere('ssh-remote'), 'open in a remote window now (ssh)');
  assert.strictEqual(openWhere('wsl'), 'open in a remote window now (wsl)');
  // a window still running a build that does not write its kind
  assert.strictEqual(openWhere(undefined), 'open in another window now');
  assert.strictEqual(openWhere(null), 'open in another window now');
});

test('restorable: a conversation already in this window is not offered again from another one', () => {
  const ix = {
    terminals: [
      { key: '20', app: 'agy', session: 'agyA', cwd: 'C:\\p', closedAt: null, shellPid: 20 },
      { key: '30', app: 'agy', session: 'agyA', cwd: 'C:\\p', closedAt: null, shellPid: 30 },
      { key: '21', app: 'claude', session: 'cl1', cwd: 'C:\\p', closedAt: null, shellPid: 21 },
      { key: 'hub:h1', app: 'claude', session: 'h1', cwd: 'C:\\p', closedAt: null, shellPid: 40, source: 'hub' },
    ],
  };
  const elsewhere = () => true;
  // 30 is on this window's screen: its own row is out, and so is the other window's copy
  assert.deepStrictEqual(store.restorable(ix, new Set(['30']), new Set(), () => false, elsewhere).map((t) => t.key), ['21']);
  // the one a hand-off is starting here is held back too
  assert.deepStrictEqual(
    store.restorable(ix, new Set(['30']), new Set(), () => false, elsewhere, new Set(['cl1'])).map((t) => t.key),
    [],
  );
});

test('unannounced: a conversation in another window is announced once, however its shell changes', () => {
  const rows = [
    { key: '20', app: 'agy', session: 'agyA', closedAt: null },
    { key: '21', app: 'claude', session: 'cl1', closedAt: null },
    { key: '22', app: 'claude', session: null, closedAt: null },
    { key: '1', app: 'claude', session: 'old1', closedAt: '2026-12-01T10:00:00.000Z' },
  ];
  assert.deepStrictEqual(store.unannounced(rows, new Set()).map((t) => t.key), ['20', '21', '22'], 'closed history is not news');
  const told = new Set(['s:agyA', '22']);
  assert.deepStrictEqual(store.unannounced(rows, told).map((t) => t.key), ['21']);
  // the same conversation under a new pid is the one already announced
  assert.deepStrictEqual(store.unannounced([{ key: '30', app: 'agy', session: 'agyA', closedAt: null }], told), []);
});

test('withoutArrangement: the chosen conversations no remembered tab mentions', () => {
  const chosen = [
    { key: '20', session: 'a' },
    { key: '21', session: 'b' },
    { key: '22', session: null },
  ];
  assert.deepStrictEqual(store.withoutArrangement(chosen, []).map((t) => t.key), ['20', '21', '22']);
  assert.deepStrictEqual(store.withoutArrangement(chosen, [['s:a', '22'], ['s:zz']]).map((t) => t.key), ['21']);
  assert.deepStrictEqual(store.withoutArrangement(chosen, [['s:a', 's:b'], ['22']]), []);
});

test('REGRESSION -- adoptAgent: another agent in the same terminal does not inherit the conversation id', () => {
  const rec = { app: 'claude', session: '1bcc1cbc', title: 'report hub', resumeFailedAt: null };
  store.adoptAgent(rec, 'shell'); // claude has quit: still worth restoring as claude
  assert.deepStrictEqual([rec.app, rec.session], ['claude', '1bcc1cbc']);
  store.adoptAgent(rec, 'claude');
  assert.strictEqual(rec.session, '1bcc1cbc');
  store.adoptAgent(rec, 'codex'); // `codex resume 1bcc1cbc` is what this used to lead to
  assert.deepStrictEqual(rec, { app: 'codex', session: null, title: null, resumeFailedAt: null });
  const fresh = { app: 'shell', session: null, title: null };
  store.adoptAgent(fresh, 'agy');
  assert.strictEqual(fresh.app, 'agy');
});

test('REGRESSION -- a Claude left behind by a dead window does not hide the conversation it was resumed from', () => {
  const oct = Date.parse('2026-10-21T06:00:13.000Z');
  const ix = {
    terminals: [
      // open in the window yesterday, under a newer Claude than the leftover
      { key: '9', app: 'claude', session: 'b6e2', agentPid: 1862500, openedAt: '2026-12-15T15:30:00.000Z', closedAt: '2026-12-15T21:34:00.000Z' },
      { key: '8', app: 'claude', session: 'own', agentPid: 700, openedAt: '2026-12-15T15:30:00.000Z', closedAt: '2026-12-15T21:34:00.000Z' },
    ],
  };
  assert.strictEqual(store.resumedSince(ix, 'b6e2', 553562, oct), true, 'a process from October, and a terminal on it since');
  // the terminal's own agent, still running: that is the conversation in use
  assert.strictEqual(store.resumedSince(ix, 'own', 700, oct), false);
  // started after the last terminal held it -- outside VS Code, or a hand-off
  assert.strictEqual(store.resumedSince(ix, 'b6e2', 42, Date.parse('2026-12-16T00:00:00.000Z')), false);
  assert.strictEqual(store.resumedSince(ix, 'b6e2', 42, undefined), false);
  assert.strictEqual(store.resumedSince(ix, 'never-recorded', 42, oct), false);

  const resolve = require(path.join(OUT, 'resolve.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-left-'));
  fs.writeFileSync(path.join(dir, '553562.json'), JSON.stringify({ sessionId: 'b6e2', startedAt: oct }));
  const procs = [{ pid: 553562, ppid: 1, name: 'claude', commandLine: 'claude --resume b6e2' }];
  assert.deepStrictEqual([...resolve.liveClaudeSessions(procs, dir)], ['b6e2']);
  const left = (s, pid, at) => store.resumedSince(ix, s, pid, at);
  assert.deepStrictEqual([...resolve.liveClaudeSessions(procs, dir, left)], []);
});

test('REGRESSION -- a restore does not write down its own arrangement of what another window has open', () => {
  const plan = [{ kind: 'tab' }, { kind: 'split', parent: 0 }, { kind: 'tab' }, { kind: 'split', parent: 2 }];
  const tokens = ['s:codex', 's:agyA', 's:agyB', 's:old'];
  const closed = '2026-12-16T03:00:00.000Z';
  // the first three are open on the desktop; only the last had been closed
  const recs = [{ closedAt: null }, { closedAt: null }, { closedAt: null }, { closedAt: closed }];
  const built = store.layoutOfPlan(store.ownArrangement(tokens, recs), plan);
  assert.deepStrictEqual(built, [['s:old']]);
  const desktop = [['s:agyA', 's:agyB'], ['s:codex']];
  const known = new Set(tokens);
  assert.deepStrictEqual(store.mergeLayout(built, desktop, known), [['s:old'], ['s:agyA', 's:agyB'], ['s:codex']]);
  // a window reopened with everything closed records what it built, as before
  const all = recs.map(() => ({ closedAt: closed }));
  assert.deepStrictEqual(store.layoutOfPlan(store.ownArrangement(tokens, all), plan), [['s:codex', 's:agyA'], ['s:agyB', 's:old']]);
});

// ------------------------------------------------ VS Code's stored layout --

const stored = require(path.join(OUT, 'stored.js'));

const layoutInfo = (tabs) =>
  JSON.stringify({ tabs: tabs.map((ids) => ({ terminals: ids.map((terminal) => ({ relativeSize: 1, terminal })) })), background: [] });

test('stored layout: tabs and pane order are read from the layoutInfo value', () => {
  assert.deepStrictEqual(stored.parseStoredLayout(layoutInfo([[5], [12, 11], [7]])), [[5], [12, 11], [7]]);
  assert.strictEqual(stored.parseStoredLayout('not json'), null);
  assert.strictEqual(stored.parseStoredLayout('{"tabs":[{"terminals":[{"terminal":"x"}]}]}'), null);
  assert.strictEqual(stored.parseStoredLayout('{}'), null);
});

test('stored layout: the n-th lowest id is the n-th oldest shell, whatever order the window lists them in', () => {
  // Listed in the order a reloaded window announces them (tab by tab), which is not creation order.
  const open = [
    { key: 'a', started: '100' },
    { key: 'd', started: '400' },
    { key: 'c', started: '300' },
    { key: 'b', started: '200' },
  ];
  // Pane 12 was dragged to the left of pane 11: the stored order is what is on screen.
  assert.deepStrictEqual(stored.seatStoredLayout([[5], [12, 11], [7]], open), [['a'], ['d', 'c'], ['b']]);
});

test('stored layout: shells started in the same second (macOS, a restore) are ordered by pid', () => {
  const open = [
    { key: 'third', started: '1797380221', pid: 5012 },
    { key: 'first', started: '1797380221', pid: 5003 },
    { key: 'second', started: '1797380221', pid: 5007 },
    { key: 'later', started: '1797380300', pid: 4000 },
  ];
  assert.deepStrictEqual(stored.seatStoredLayout([[9, 8], [7, 10]], open), [['third', 'second'], ['first', 'later']]);
});

test('stored layout: Linux start tokens are ranked by their ticks', () => {
  const open = [
    { key: 'late', started: 'boot1+900' },
    { key: 'early', started: 'boot1+50' },
  ];
  assert.deepStrictEqual(stored.seatStoredLayout([[3, 4]], open), [['early', 'late']]);
});

test('stored layout: no seating when the file cannot be matched to the terminals', () => {
  const two = [
    { key: 'a', started: '100' },
    { key: 'b', started: '200' },
  ];
  assert.strictEqual(stored.seatStoredLayout([[1], [2], [3]], two), null, 'a different number of terminals');
  assert.strictEqual(stored.seatStoredLayout([[1, 2]], [two[0], { key: 'b' }]), null, 'a shell with no start time');
  assert.strictEqual(stored.seatStoredLayout([[1, 2]], [two[0], { key: 'b', started: '100' }]), null, 'two shells started together');
  assert.strictEqual(
    stored.seatStoredLayout([[1, 2]], [{ key: 'a', started: '100', pid: 7 }, { key: 'b', started: '100', pid: 7 }]),
    null,
    'the same pid twice',
  );
  assert.strictEqual(stored.seatStoredLayout([[1, 1]], two), null, 'an id named twice');
  assert.strictEqual(stored.seatStoredLayout([], []), null);
});

test('stored layout: a terminal the file does not list no longer fails the reading once the rest is known', () => {
  const seat = (key, started, pid) => ({ key, started, pid });
  const five = [seat('zet', '100', 1), seat('agyA', '200', 2), seat('codex', '300', 3), seat('agyB', '400', 4), seat('jhu', '500', 5)];
  const tabs = [[5, 13], [7, 12], [11]];
  const first = stored.seatWithMemory(tabs, five);
  assert.deepStrictEqual(first.tabs, [['zet', 'jhu'], ['agyA', 'agyB'], ['codex']]);
  assert.deepStrictEqual(first.memory.outside, []);

  // after a reload an extension opens a terminal the file never lists: nothing remembered -> refused, as before
  const six = [...five, seat('extra', '600', 6)];
  assert.strictEqual(stored.seatWithMemory(tabs, six), null);
  assert.strictEqual(stored.seatStoredLayout(tabs, six), null);
  // with the earlier seating remembered, the ids keep their shells and the extra one is set aside
  const second = stored.seatWithMemory(tabs, six, first.memory);
  assert.deepStrictEqual(second.tabs, first.tabs);
  assert.deepStrictEqual(second.memory.outside, ['6@600']);

  // the panes are dragged: same ids, new places
  assert.deepStrictEqual(stored.seatWithMemory([[11], [12, 7], [13, 5]], six, second.memory).tabs, [['codex'], ['agyB', 'agyA'], ['jhu', 'zet']]);
  // a new terminal is split in: one new id, one terminal that is neither known nor outside
  const seven = [...six, seat('new', '700', 7)];
  const third = stored.seatWithMemory([[5, 13, 20], [7, 12], [11]], seven, second.memory);
  assert.deepStrictEqual(third.tabs, [['zet', 'jhu', 'new'], ['agyA', 'agyB'], ['codex']]);
  assert.deepStrictEqual(third.memory.outside, ['6@600']);
  // the one set aside is shown after all: it is the only terminal left for the new id
  const fourth = stored.seatWithMemory([[5, 13], [7, 12], [11], [21]], six, second.memory);
  assert.deepStrictEqual(fourth.tabs[3], ['extra']);
  assert.deepStrictEqual(fourth.memory.outside, []);
});

test('stored layout: what was remembered of dead shells is not trusted', () => {
  const seat = (key, started, pid) => ({ key, started, pid });
  // VS Code restarted: ids count from 1 again and the remembered shells are gone
  const memory = { known: { 1: '9@50', 2: '8@60' }, outside: ['7@70'] };
  const got = stored.seatWithMemory([[2], [1]], [seat('a', '100', 1), seat('b', '200', 2)], memory);
  assert.deepStrictEqual(got.tabs, [['b'], ['a']]);
  assert.deepStrictEqual(got.memory, { known: { 1: '1@100', 2: '2@200' }, outside: [] });
  // a background id the file does list takes a rank like any other
  assert.deepStrictEqual(stored.seatWithMemory([[3], [1]], [seat('a', '100', 1), seat('bg', '150', 9), seat('c', '200', 2)], undefined, [2]).tabs, [['c'], ['a']]);
  assert.deepStrictEqual(stored.parseStoredBackground('{"tabs":[],"background":[4,"x",6]}'), [4, 6]);
  assert.deepStrictEqual(stored.parseStoredBackground('nope'), []);
});

test('stored layout: a file written before the last terminal change is not trusted', () => {
  assert.strictEqual(stored.isSettled(10_000, 9_000), false);
  assert.strictEqual(stored.isSettled(9_000 + stored.SETTLE_MS, 9_000), true);
  assert.strictEqual(stored.isSettled(5_000, 9_000), false);
});

test('stored layout: the state file is read from disk, and a missing one reads as nothing', (t) => {
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch {
    t.skip('this Node has no built-in SQLite');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vi-stored-'));
  try {
    const storage = path.join(dir, 'ws1', 'geniuspudding.visual-impression');
    fs.mkdirSync(storage, { recursive: true });
    const file = stored.stateDbBeside(storage);
    assert.strictEqual(file, path.join(dir, 'ws1', 'state.vscdb'));
    assert.strictEqual(stored.readStoredLayout(file), null);
    const db = new sqlite.DatabaseSync(file);
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('other', 'x');
    db.close();
    assert.strictEqual(stored.readStoredLayout(file), null, 'no layout entry yet');
    const db2 = new sqlite.DatabaseSync(file);
    db2.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(stored.LAYOUT_KEY, layoutInfo([[1, 2]]));
    db2.close();
    const got = stored.readStoredLayout(file);
    assert.deepStrictEqual(stored.parseStoredLayout(got.raw), [[1, 2]]);
    assert.ok(got.writtenMs > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
