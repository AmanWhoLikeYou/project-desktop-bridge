import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertChatScope, directory, sharedFolder } from '../src/config.mjs';
import { createDesktop } from '../src/desktop.mjs';
import { finalStates, openStore } from '../src/store.mjs';
import { antigravityResult, codexResult, parseAntigravityLog, returnMarker, taskMarker } from '../src/transcript.mjs';
import { workOnce } from '../src/worker.mjs';

const here = directory(process.cwd());
const link = { id: 'collaboration', root: here, codex: { projectId: randomUUID(), hostId: 'local' }, antigravity: { projectId: randomUUID() } };
const transcriptBaseline = () => ({ offset: 0, identity: null });

function request(provider, target, returnMode = 'notify') {
  return { linkId: link.id, origin: { id: randomUUID(), provider }, requestId: randomUUID(), target,
    prompt: 'Only return the acceptance marker', account: 'test-account', returnMode };
}

function codexThread(id, status = { type: 'idle' }) {
  return { id, kind: 'codex', cwd: here.path, hostId: link.codex.hostId, projectId: link.codex.projectId, status };
}

function finalTurn(id, text) {
  return { id, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text }] };
}

async function codexDesktop(dispatch) {
  class NativeDesktopRelay {
    async requestDesktop(operation, args, options) {
      await options.beforeSend?.();
      if (operation === 'list_projects') {
        return { result: { projects: [{ projectId: link.codex.projectId, hostId: 'local', projectKind: 'local', path: here.path }] } };
      }
      return { result: await dispatch(operation, args) };
    }
  }
  const modules = {
    native: { NativeDesktopRelay, desktopTaskSocketPath() {}, accountRelaySocketPath() {} },
    accounts: { readBridgeAccounts() {}, requireBridgeAccounts: () => ({ codex: 'test-account' }), assertAccountIdentity() {} },
    agConfig: { readAntigravityConfigurationJson: async () => ({
      id: link.antigravity.projectId, projectResources: { resources: [{ folderUri: pathToFileURL(here.path).href }] }
    }) }
  };
  return createDesktop({ modules, remoteDispatch: null });
}

test('one exact shared directory is sufficient and the target project must match', () => {
  assert.deepEqual(sharedFolder(here.path, [here.path, '/different'], [here.path]), here);
  assert.throws(() => sharedFolder(here.path, ['/different'], [here.path]), { code: 'PROJECT_SCOPE_CHANGED' });
  const row = { id: randomUUID(), projectId: link.antigravity.projectId, roots: [here.path, '/different'] };
  assert.equal(assertChatScope(link, 'antigravity', row), row);
  assert.throws(() => assertChatScope(link, 'antigravity', { ...row, projectId: randomUUID() }), { code: 'CHAT_OUT_OF_SCOPE' });
  assert.throws(() => assertChatScope(link, 'codex', { projectId: link.codex.projectId, hostId: 'remote-wsl:Ubuntu', roots: [here.path] }), { code: 'HOST_MISMATCH' });
});

test('Codex listing exposes a bounded window even when scope filters most of its chats', async () => {
  const visible = codexThread(randomUUID());
  const hidden = Array.from({ length: 49 }, () => ({ ...codexThread(randomUUID()), projectId: randomUUID() }));
  let inventory = { threads: [visible, ...hidden], pinnedThreads: [visible] };
  const desktop = await codexDesktop((operation, args) => {
    assert.equal(operation, 'list_threads');
    assert.equal(args.limit, 50);
    return inventory;
  });
  const bounded = await desktop.list(link, 'codex', 'test-account');
  assert.deepEqual(bounded.chats.map(chat => chat.id), [visible.id]);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.limit, 50);
  inventory = { threads: [visible], pinnedThreads: [visible] };
  assert.equal((await desktop.list(link, 'codex', 'test-account')).truncated, false);
  inventory.page = { nextCursor: 'older' };
  assert.equal((await desktop.list(link, 'codex', 'test-account')).truncated, true);
});

test('the job receipt is idempotent and bound to origin and account', () => {
  const store = openStore(':memory:');
  const input = request('antigravity', { title: 'Verification' });
  const job = store.submit(input);
  assert.equal(store.submit(input).id, job.id);
  assert.throws(() => store.submit({ ...input, prompt: 'different' }), { code: 'REQUEST_CONFLICT' });
  assert.throws(() => store.owned(job.id, input.origin, 'another-account'), { code: 'JOB_NOT_FOUND' });
  assert.equal(store.owned(job.id, input.origin, input.account).id, job.id);
  store.close();
});

test('new and existing native targets complete in both directions and notify their exact source once', async () => {
  const store = openStore(':memory:');
  const existing = randomUUID();
  const inputs = [request('antigravity', { title: 'Codex task' }), request('codex', { title: 'Antigravity task' }), request('codex', { chatId: existing })];
  const jobs = inputs.map(input => store.submit(input));
  const events = [];
  const desktop = {
    transcriptBaseline,
    validateLink: async () => {},
    async send(_link, provider, target, prompt) {
      const chatId = target.chatId ?? randomUUID();
      events.push({ provider, target, chatId, prompt });
      return { chatId };
    },
    async observe(_link, _provider, id, marker) {
      return { outcome: events.some(row => row.chatId === id && row.prompt.startsWith(marker))
        ? { state: 'completed', nativeTurnId: '1', result: 'BRIDGE-ACCEPTED' } : null };
    }
  };
  for (let i = 0; i < 5; i++) await workOnce(store, desktop, link);
  for (let i = 0; i < jobs.length; i++) {
    const job = store.read(jobs[i].id);
    const notification = events.filter(row => row.prompt.startsWith(returnMarker(job.id)));
    assert.equal(job.state, 'completed');
    assert.equal(job.returnState, 'delivered');
    assert.equal(notification.length, 1);
    assert.equal(notification[0].chatId, inputs[i].origin.id);
    assert.match(notification[0].prompt, /BRIDGE-ACCEPTED/);
  }
  assert.equal(events.filter(row => row.target.title).length, 2);
  assert.ok(events.some(row => row.chatId === existing && row.prompt.startsWith(taskMarker(jobs[2].id))));
  store.close();
});

test('uncertain sends and expired worker claims are observed without resending', async () => {
  const store = openStore(':memory:');
  const job = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  let sent = 0;
  const desktop = { validateLink: async () => {}, async send() { sent++; throw new Error('lost acknowledgement'); }, observe: async () => ({ outcome: null }) };
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).state, 'delivery_unknown');
  store.update(store.read(job.id), 'delivery_unknown', { retryAt: 0 });
  const expired = store.submit(request('codex', { chatId: randomUUID() }, 'inline'));
  store.update(expired, 'dispatching', { leaseUntil: 0 });
  await workOnce(store, desktop, link);
  assert.equal(store.read(expired.id).state, 'delivery_unknown');
  assert.equal(sent, 1);
  store.close();
});

test('an Antigravity final result belongs to exactly the marked execution', () => {
  const marker = taskMarker(randomUUID());
  const fixture = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: marker },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'answer', thinking: 'private' },
    { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'another question' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'another answer' }
  ].map(row => JSON.stringify(row)).join('\n');
  const records = parseAntigravityLog(`${fixture}\n{"partial":`);
  assert.equal(antigravityResult(records, marker, false).state, 'running');
  assert.equal(antigravityResult(records, marker, true).result, 'answer');
  assert.doesNotMatch(JSON.stringify(records), /private/);
});

test('a Codex turn reports its own final response, and interleaved input stays uncertain', () => {
  const marker = taskMarker(randomUUID());
  const user = { type: 'userMessage', content: [{ type: 'text', text: marker }] };
  const turn = { id: 'turn1', status: 'completed', items: [user, { type: 'agentMessage', phase: 'commentary', text: 'working' },
    { type: 'agentMessage', phase: 'final_answer', text: 'done' }] };
  assert.equal(codexResult([turn], marker).result, 'done');
  assert.equal(codexResult([{ ...turn, items: [...turn.items, user] }], marker).state, 'delivery_unknown');
});

test('Codex Desktop transport envelopes identify bridge input without exporting other tool output', () => {
  const marker = returnMarker(randomUUID());
  const text = `<codex_delegation>\n  <source_thread_id>${randomUUID()}</source_thread_id>\n  <input>${marker}\nThe receipt is ready.</input>\n</codex_delegation>`;
  const item = { type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread', output: { text, truncated: false } };
  assert.equal(codexResult([{ id: 'callback', items: [item], status: 'inProgress' }], marker).nativeTurnId, 'callback');
  assert.equal(codexResult([{ id: 'unrelated', items: [{ ...item, namespace: 'another_tool' }], status: 'completed' }], marker), null);
});

test('an Agent API follow-up is correlated without rewriting its system-message origin', () => {
  const marker = taskMarker(randomUUID());
  const fixture = [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `Host notification.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T15:29:33Z sender=system priority=MESSAGE_PRIORITY_HIGH content=${marker}\nNative follow-up\n</SYSTEM_MESSAGE>` },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'native result' }
  ].map(row => JSON.stringify(row)).join('\n');
  const records = parseAntigravityLog(`${fixture}\n`);
  assert.equal(records[0].role, 'handoff');
  assert.equal(antigravityResult(records, marker, true).result, 'native result');
});

test('a bound Codex job recovers from truncated input and unblocks the next job in the same chat', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const id = randomUUID();
  const firstTurnId = randomUUID();
  const nextTurnId = randomUUID();
  const saved = store.submit(request('antigravity', { chatId: id }, 'inline'));
  store.update(saved, 'running', { targetChatId: id, nativeTurnId: firstTurnId });
  const queued = store.submit(request('antigravity', { chatId: id }, 'inline'));
  let sends = 0;
  const desktop = await codexDesktop((operation, args) => {
    assert.equal(args.threadId, id);
    if (operation === 'send_message_to_thread') {
      ++sends;
      assert.ok(args.prompt.startsWith(taskMarker(queued.id)));
      return { threadId: id, status: 'accepted', turnId: nextTurnId };
    }
    assert.equal(operation, 'read_thread');
    return { thread: codexThread(id), turns: sends ? [finalTurn(nextTurnId, 'next reply')] : [
      { ...finalTurn(firstTurnId, 'first reply'), items: [
        { type: 'agentMessage', phase: 'commentary', text: 'working' },
        ...finalTurn(firstTurnId, 'first reply').items
      ] }
    ] };
  });
  await workOnce(store, desktop, link);
  assert.equal(store.read(saved.id).state, 'completed');
  assert.equal(store.read(saved.id).result, 'first reply');
  assert.equal(sends, 0);
  await workOnce(store, desktop, link);
  assert.equal(store.read(queued.id).state, 'accepted');
  assert.equal(store.read(queued.id).nativeTurnId, nextTurnId);
  await workOnce(store, desktop, link);
  assert.equal(store.read(queued.id).state, 'completed');
  assert.equal(store.read(queued.id).result, 'next reply');
  assert.equal(sends, 1);
});

test('native receipts bind an explicit first turn, and a thread-only receipt still binds by marker', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const first = store.submit(request('antigravity', { title: 'Explicit turn' }, 'inline'));
  const second = store.submit(request('antigravity', { title: 'Thread-only receipt' }, 'inline'));
  const firstId = randomUUID();
  const secondId = randomUUID();
  const firstTurnId = randomUUID();
  const secondTurnId = randomUUID();
  const desktop = await codexDesktop((operation, args) => {
    if (operation === 'create_thread') {
      return args.title === 'Explicit turn'
        ? { threadId: firstId, hostId: 'local', firstTurn: { id: firstTurnId, status: 'waitingOnUserInput' } }
        : { threadId: secondId, hostId: 'local' };
    }
    assert.equal(operation, 'read_thread');
    const id = args.threadId;
    const turn = id === firstId ? finalTurn(firstTurnId, 'explicit') : finalTurn(secondTurnId, 'marker');
    if (id === secondId) turn.items.unshift({ type: 'userMessage', content: [{ type: 'text', text: taskMarker(second.id) }] });
    return { thread: codexThread(id), turns: [turn] };
  });
  await workOnce(store, desktop, link);
  assert.equal(store.read(first.id).state, 'needs_input');
  assert.equal(store.read(first.id).nativeTurnId, firstTurnId);
  assert.equal(store.read(second.id).nativeTurnId, undefined);
  await workOnce(store, desktop, link);
  assert.equal(store.read(first.id).result, 'explicit');
  assert.equal(store.read(second.id).nativeTurnId, secondTurnId);
  assert.equal(store.read(second.id).result, 'marker');
});

test('the WSL gateway checks the project once before a write and preserves cursor and receipt fields', { skip: process.platform !== 'win32' }, t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'project-bridge-gateway-test-'));
  const source = path.join(folder, 'src');
  mkdirSync(source);
  const manifest = path.join(folder, 'package.json');
  const accountModule = path.join(source, 'bridge-account-context.mjs');
  const relayModule = path.join(source, 'native-relay.mjs');
  const trace = path.join(folder, 'calls.txt');
  t.after(() => {
    for (const file of [manifest, accountModule, relayModule, trace]) rmSync(file, { force: true });
    rmdirSync(source);
    rmdirSync(folder);
  });
  const account = 'test-account';
  const hostId = 'remote-wsl:Ubuntu';
  const projectId = randomUUID();
  const root = '/home/bridge-tests/project';
  const threadId = randomUUID();
  const turnId = randomUUID();
  const snapshot = { thread: { id: threadId, hostId, projectId, cwd: root, kind: 'codex', status: { type: 'idle' } } };
  const rawInventory = { threads: [snapshot.thread, ...Array.from({ length: 49 }, () => (
    { id: randomUUID(), hostId, cwd: '/outside', projectId }
  ))], pinnedThreads: [] };
  const sendReceipt = { threadId, status: 'accepted', turnId };
  const createReceipt = { threadId, hostId, firstTurn: { id: turnId, status: 'accepted' } };
  writeFileSync(manifest, JSON.stringify({ version: '2.7.8' }));
  writeFileSync(accountModule, `
    export function readBridgeAccounts() {}
    export function assertAccountIdentity() {}
    export function requireBridgeAccounts() { return { codex: ${JSON.stringify(account)} }; }
  `);
  writeFileSync(relayModule, `
    import { appendFileSync } from 'node:fs';
    export function desktopTaskSocketPath() {}
    export function accountRelaySocketPath() {}
    export class NativeDesktopRelay {
      async requestDesktop(operation, args, options) {
        await options.beforeSend();
        appendFileSync(${JSON.stringify(trace)}, operation + '\\n');
        if (operation === 'list_projects') {
          const projects = process.env.PROJECT_BRIDGE_TEST_MISSING_PROJECT === '1'
            ? [] : ${JSON.stringify([{ projectId, hostId, projectKind: 'remote', path: root }])};
          return { result: { projects } };
        }
        if (operation === 'read_thread') return { result: { ...${JSON.stringify(snapshot)}, page: { nextCursor: args.cursor } } };
        if (operation === 'list_threads') return { result: ${JSON.stringify(rawInventory)} };
        if (args.prompt === 'uncertain') throw Object.assign(new Error('lost receipt'), { sent: false, reachedCompanion: true });
        return { result: operation === 'create_thread' ? ${JSON.stringify(createReceipt)} : ${JSON.stringify(sendReceipt)} };
      }
    }
  `);
  const gateway = fileURLToPath(new URL('../src/wsl-native.mjs', import.meta.url));
  const options = args => ({
    env: { ...process.env, PROJECT_BRIDGE_UPSTREAM: folder, PROJECT_BRIDGE_TEST_MISSING_PROJECT: '0' }, windowsHide: true, encoding: 'utf8',
    input: JSON.stringify({ account, hostId, projectId, root, receiptId: randomUUID(), args })
  });
  const invoke = (operation, args) => JSON.parse(execFileSync(process.execPath, [gateway, operation], options(args)));
  const takeTrace = () => {
    const operations = readFileSync(trace, 'utf8').trim().split('\n');
    writeFileSync(trace, '');
    return operations;
  };
  assert.deepEqual(invoke('send_message_to_thread', { threadId, prompt: 'task' }), sendReceipt);
  assert.deepEqual(takeTrace(), ['list_projects', 'read_thread', 'send_message_to_thread']);
  assert.deepEqual(invoke('create_thread', { title: 'Test', prompt: 'task' }), createReceipt);
  assert.deepEqual(takeTrace(), ['list_projects', 'create_thread']);
  assert.deepEqual(invoke('read_thread', { threadId, turnLimit: 5, cursor: 'next-page' }).page, { nextCursor: 'next-page' });
  assert.deepEqual(takeTrace(), ['list_projects', 'read_thread']);
  assert.deepEqual(invoke('list_threads', {}), { threads: [snapshot.thread], pinnedThreads: [], truncated: true });
  assert.deepEqual(takeTrace(), ['list_projects', 'list_threads']);
  const missing = options({ title: 'Test', prompt: 'task' });
  missing.env.PROJECT_BRIDGE_TEST_MISSING_PROJECT = '1';
  const rejected = spawnSync(process.execPath, [gateway, 'create_thread'], missing);
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stderr).code, 'WSL_PROJECT_SCOPE');
  assert.deepEqual(takeTrace(), ['list_projects']);
  const uncertain = spawnSync(process.execPath, [gateway, 'send_message_to_thread'], options({ threadId, prompt: 'uncertain' }));
  assert.equal(uncertain.status, 1);
  assert.equal(JSON.parse(uncertain.stderr).deliveryState, 'unknown');
});

test('Codex history uses scoped cursors only for a bound turn and limits traversal', async () => {
  const id = randomUUID();
  const turnId = randomUUID();
  const pages = [];
  const desktop = await codexDesktop((operation, args) => {
    assert.equal(operation, 'read_thread');
    assert.equal(args.threadId, id);
    assert.equal(args.turnLimit, 5);
    pages.push(args.cursor);
    const page = Number(args.cursor ?? 0);
    const turns = page === 2 ? [finalTurn(turnId, 'from page three')] : [finalTurn(`other-${page}`, 'other reply')];
    return { thread: codexThread(id), turns, page: { nextCursor: String(page + 1) } };
  });
  const marker = taskMarker(randomUUID());
  const unmatched = await desktop.observe(link, 'codex', id, marker, 'test-account');
  assert.equal(unmatched.outcome, null);
  assert.deepEqual(pages.splice(0), [undefined]);
  const matched = await desktop.observe(link, 'codex', id, marker, 'test-account', turnId);
  assert.deepEqual(matched.outcome, { state: 'completed', nativeTurnId: turnId, result: 'from page three' });
  assert.deepEqual(pages.splice(0), [undefined, '1', '2']);
  const missing = await desktop.observe(link, 'codex', id, marker, 'test-account', randomUUID());
  assert.equal(missing.idle, true);
  assert.equal(missing.outcome, null);
  assert.deepEqual(pages, [undefined, '1', '2', '3', '4']);
});

test('Codex approval flags apply only to the current bound turn', async () => {
  const id = randomUUID();
  const current = { id: randomUUID(), status: 'inProgress', items: [] };
  const earlier = { id: randomUUID(), status: 'inProgress', items: [] };
  const thread = codexThread(id, { type: 'active', activeFlags: ['waitingOnApproval'] });
  const desktop = await codexDesktop((_operation, args) => ({
    thread, turns: args.cursor ? [earlier] : [current], page: { nextCursor: args.cursor ? null : 'older' }
  }));
  const marker = taskMarker(randomUUID());
  const active = await desktop.observe(link, 'codex', id, marker, 'test-account', current.id);
  assert.equal(active.active, true);
  assert.equal(active.outcome.state, 'needs_input');
  const historical = await desktop.observe(link, 'codex', id, marker, 'test-account', earlier.id);
  assert.equal(historical.active, false);
  assert.equal(historical.outcome.state, 'running');
});

test('quoted markers and markers followed by extra text cannot bind a turn', () => {
  const marker = taskMarker(randomUUID());
  const delegation = body => ({ type: 'functionCallOutput', namespace: 'codex_app', name: 'send_message_to_thread', output: {
    text: `<codex_delegation>\n<source_thread_id>${randomUUID()}</source_thread_id>\n<input>${body}</input>\n</codex_delegation>`
  } });
  const user = text => ({ type: 'userMessage', content: [{ type: 'text', text }] });
  const original = finalTurn('original', 'original result');
  original.items.unshift(delegation(`${marker}\r\nTask body`));
  const quote = finalTurn('quote', 'quoted');
  quote.items.unshift(user(`Handoff details\n${marker}`), delegation(`Previously sent: ${marker}`));
  const suffix = finalTurn('suffix', 'suffix');
  suffix.items.unshift(user(`${marker} was the old task`));
  const blocks = finalTurn('blocks', 'commented');
  const laterBlock = user('Discuss the prior handoff');
  laterBlock.content.push({ type: 'text', text: marker });
  blocks.items.unshift(laterBlock);
  assert.equal(codexResult([quote, suffix, original], marker).nativeTurnId, original.id);
  assert.equal(codexResult([quote, suffix, blocks], marker), null);
  assert.equal(codexResult([original, { ...original, id: 'duplicate' }], marker).state, 'delivery_unknown');

  const records = [
    { index: 0, role: 'user', text: `<USER_REQUEST>\r\n${marker}\r\nTask body\r\n</USER_REQUEST>` },
    { index: 1, role: 'assistant', finalCandidate: true, text: 'original result' },
    { index: 2, role: 'user', text: `Handoff details\n${marker}` },
    { index: 3, role: 'user', text: `${marker} was the old task` }
  ];
  assert.equal(antigravityResult(records, marker, true).result, 'original result');
  assert.equal(antigravityResult(records.slice(2), marker, true), null);
});

test('identical transient errors advance retryAt without restarting reconciliation', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const saved = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  store.update(saved, 'accepted');
  let reads = 0;
  const desktop = { validateLink: async () => {}, async observe() {
    ++reads;
    throw Object.assign(new Error('not ready'), { code: 'HISTORY_UNAVAILABLE' });
  } };
  await workOnce(store, desktop, link);
  const first = store.read(saved.id);
  now = first.retryAt;
  await workOnce(store, desktop, link);
  const second = store.read(saved.id);
  assert.ok(second.retryAt > first.retryAt);
  assert.equal(second.reconcileDeadline, first.reconcileDeadline);
  assert.deepEqual(second.workerDiagnostic, first.workerDiagnostic);
  await workOnce(store, desktop, link);
  assert.equal(reads, 2);
  assert.equal(store.read(saved.id).seq, second.seq);
});

test('idle grace expires across a restart, releases the target, and enqueues one notification', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const folder = mkdtempSync(path.join(tmpdir(), 'project-bridge-test-'));
  const file = path.join(folder, 'isolated.sqlite');
  let store = openStore(file);
  t.after(() => {
    store.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
    rmdirSync(folder);
  });
  const target = { chatId: randomUUID() };
  const job = store.submit(request('antigravity', target));
  store.update(job, 'delivery_unknown');
  const queued = store.submit(request('antigravity', target, 'inline'));
  const sends = [];
  const desktop = {
    transcriptBaseline,
    validateLink: async () => {},
    async observe(_link, _provider, id, marker) {
      return { outcome: sends.some(send => send.id === id && send.prompt.startsWith(marker))
        ? { state: 'running', nativeTurnId: 'seen' } : null, idle: true, active: false };
    },
    async send(_link, _provider, destination, prompt) {
      sends.push({ id: destination.chatId, prompt });
      return { chatId: destination.chatId };
    }
  };
  await workOnce(store, desktop, link);
  const observed = store.read(job.id);
  assert.equal(observed.state, 'delivery_unknown');
  assert.equal(store.read(queued.id).state, 'queued');
  assert.ok(observed.idleDeadline > now);
  store.close();
  store = openStore(file);
  now = observed.idleDeadline - 1;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).idleDeadline, observed.idleDeadline);
  assert.equal(store.read(job.id).state, 'delivery_unknown');
  assert.equal(sends.length, 0);
  now++;
  await workOnce(store, desktop, link);
  const expired = store.read(job.id);
  assert.ok(finalStates.has(expired.state));
  assert.equal(expired.state, 'unverified');
  assert.equal(expired.returnState, 'pending');
  assert.equal(expired.diagnostic.code, 'RESULT_UNVERIFIED');
  assert.match(expired.diagnostic.reason, /idle/);
  assert.equal(expired.seq, observed.seq + 1);
  await workOnce(store, desktop, link);
  assert.equal(store.read(queued.id).state, 'accepted');
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).returnState, 'delivered');
  assert.equal(store.pending(link.id).some(pending => pending.id === job.id), false);
  const notifications = sends.filter(send => send.prompt.startsWith(returnMarker(job.id)));
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].id, job.origin.id);
  assert.match(notifications[0].prompt, /unverified（结果待核实）/);
});

test('unreadable history has a hard deadline, while fresh evidence of activity preserves a live job', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const first = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  const second = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  store.update(first, 'running', { nativeTurnId: 'first' });
  store.update(second, 'running', { nativeTurnId: 'second' });
  let readable = false;
  const desktop = { validateLink: async () => {}, async observe(_link, _provider, _chat, _marker, _account, turnId) {
    if (readable && turnId === 'second') return { outcome: { state: 'needs_input', nativeTurnId: turnId }, active: true };
    throw Object.assign(new Error('read blocked'), { code: 'HISTORY_UNAVAILABLE' });
  } };
  await workOnce(store, desktop, link);
  const initial = store.read(first.id);
  assert.equal(initial.idleDeadline, null);
  assert.ok(initial.reconcileDeadline > now);
  now = initial.reconcileDeadline;
  readable = true;
  await workOnce(store, desktop, link);
  const expired = store.read(first.id);
  assert.equal(expired.state, 'unverified');
  assert.match(expired.diagnostic.reason, /HISTORY_UNAVAILABLE.*read blocked/);
  const active = store.read(second.id);
  assert.equal(active.state, 'needs_input');
  assert.equal(active.reconcileDeadline, null);
  assert.equal(active.idleDeadline, null);
});

test('delayed return confirmation uses a grace window and never resends an uncertain receipt', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const job = store.submit(request('antigravity', { chatId: randomUUID() }));
  store.update(job, 'completed', { returnState: 'pending', result: 'ready' });
  let sends = 0;
  let visible = false;
  const desktop = {
    transcriptBaseline,
    validateLink: async () => {},
    async send(_link, _provider, destination, prompt) {
      assert.equal(destination.chatId, job.origin.id);
      assert.ok(prompt.startsWith(returnMarker(job.id)));
      ++sends;
      return { chatId: destination.chatId };
    },
    async observe(_link, _provider, id, marker) {
      assert.equal(id, job.origin.id);
      assert.equal(marker, returnMarker(job.id));
      return { outcome: visible ? { state: 'running' } : null };
    }
  };
  await workOnce(store, desktop, link);
  const sending = store.read(job.id);
  assert.equal(sending.returnState, 'sending');
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).returnState, 'sending');
  now = sending.returnConfirmDeadline - 1;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).returnState, 'sending');
  now++;
  await workOnce(store, desktop, link);
  const unknown = store.read(job.id);
  assert.equal(unknown.returnState, 'unknown');
  now = unknown.retryAt;
  visible = true;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).returnState, 'delivered');
  assert.equal(sends, 1);
});

test('an uncertain native notification send is confirmed without retrying the send', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const job = store.submit(request('antigravity', { chatId: randomUUID() }));
  store.update(job, 'completed', { returnState: 'pending', result: 'ready' });
  let sends = 0;
  const desktop = {
    transcriptBaseline,
    validateLink: async () => {},
    async send() {
      ++sends;
      throw Object.assign(new Error('lost receipt'), { code: 'RELAY_TIMEOUT', sent: false, reachedCompanion: true });
    },
    async observe(_link, _provider, id, marker) {
      assert.equal(id, job.origin.id);
      assert.equal(marker, returnMarker(job.id));
      return { outcome: { state: 'running' } };
    }
  };
  await workOnce(store, desktop, link);
  const sending = store.read(job.id);
  assert.equal(sending.returnState, 'sending');
  assert.ok(sending.returnConfirmDeadline > sending.retryAt);
  t.mock.method(Date, 'now', () => sending.retryAt);
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).returnState, 'delivered');
  assert.equal(sends, 1);
});
