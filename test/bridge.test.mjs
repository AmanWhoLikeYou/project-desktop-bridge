import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertChatScope, defaultCodexEffort, defaultCodexModel, digest, directory, sharedFolder } from '../src/config.mjs';
import { createDesktop } from '../src/desktop.mjs';
import { finalStates, openStore } from '../src/store.mjs';
import { antigravityResult, codexResult, parseAntigravityLog, returnMarker, taskMarker } from '../src/transcript.mjs';
import { publicJob, submitJob, workOnce } from '../src/worker.mjs';

const here = directory(process.cwd());
const link = { id: 'collaboration', root: here, codex: { projectId: randomUUID(), hostId: 'local' }, antigravity: { projectId: randomUUID() } };
const transcriptBaseline = () => ({ offset: 0, identity: null });

function databaseFixture(t) {
  const parent = realpathSync.native(tmpdir());
  const folder = mkdtempSync(path.join(parent, 'project-bridge-db-'));
  const file = path.join(folder, 'bridge.sqlite');
  const connections = [];
  t.after(() => {
    for (const db of connections.reverse()) db.close();
    assert.equal(path.dirname(realpathSync.native(folder)), parent);
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
    rmdirSync(folder);
  });
  return { file, open() {
    const connection = openStore(file);
    connections.push(connection);
    return connection;
  } };
}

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

async function codexDesktop(dispatch, verifyAccount = () => {}) {
  class NativeDesktopRelay {
    async requestDesktop(operation, args, options) {
      await options.beforeSend?.();
      if (operation === 'list_projects') {
        return { result: { projects: [{ projectId: link.codex.projectId, hostId: 'local', projectKind: 'local', path: here.path }] } };
      }
      return { result: await dispatch(operation, args, options) };
    }
  }
  const modules = {
    native: { NativeDesktopRelay, desktopTaskSocketPath() {}, accountRelaySocketPath() {} },
    creationReceipts: { creationRequestHash: digest },
    accounts: { readBridgeAccounts() {}, requireBridgeAccounts: () => ({ codex: 'test-account' }), assertAccountIdentity: verifyAccount },
    agConfig: { readAntigravityConfigurationJson: async () => ({
      id: link.antigravity.projectId, projectResources: { resources: [{ folderUri: pathToFileURL(here.path).href }] }
    }) }
  };
  return createDesktop({ modules, remoteDispatch: null, warmModels: null });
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

test('authenticated repeats bypass availability checks and reject incompatible model settings', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const input = request('antigravity', { chatId: randomUUID() }, 'inline');
  const { origin, account } = input;
  let reads = 0;
  const desktop = { async read() { reads++; } };
  await assert.rejects(submitJob(store, desktop, link, origin, account, input), { code: 'WORKER_UNAVAILABLE' });
  store.heartbeat(link.id);
  const saved = await submitJob(store, desktop, link, origin, account, input);
  const existing = store.read(saved.jobId);
  const defaults = { model: defaultCodexModel, effort: defaultCodexEffort };
  assert.equal(existing.fingerprint, digest([input.target, input.prompt, input.returnMode, account, defaults]));
  assert.equal(store.existingRequest({ ...input, ...defaults }).id, saved.jobId);
  assert.equal(reads, 1);
  t.mock.method(Date, 'now', () => existing.createdAt + 180000);
  assert.equal((await submitJob(store, desktop, link, origin, account, input)).jobId, saved.jobId);
  assert.equal((await submitJob(store, desktop, link, origin, account, { ...input, ...defaults })).jobId, saved.jobId);
  await assert.rejects(submitJob(store, desktop, link, origin, account, { ...input, model: 'other-model' }), { code: 'REQUEST_CONFLICT' });
  await assert.rejects(submitJob(store, desktop, link, { ...origin, resultTurn: true }, account, input), { code: 'RESULT_LOOP' });
  const reverse = { ...origin, provider: 'codex' };
  await assert.rejects(submitJob(store, desktop, link, reverse, account, { ...input, model: 'gpt-6.3-astra' }), { code: 'INVALID_MODEL' });
  await assert.rejects(submitJob(store, desktop, link, reverse, account, { ...input, effort: 'none' }), { code: 'UNSUPPORTED_OPTION' });
  assert.equal(reads, 1);
  const configured = { ...input, requestId: randomUUID(), model: 'a-model', effort: 'xhigh' };
  const configuredJob = store.submit(configured);
  assert.equal(store.existingRequest({ ...configured, model: ' a-model ' }).id, configuredJob.id);
  assert.throws(() => store.submit({ ...configured, effort: 'high' }), { code: 'REQUEST_CONFLICT' });
  const legacy = { ...input, requestId: randomUUID() };
  const legacyJob = store.submit(legacy);
  assert.equal((await submitJob(store, desktop, link, origin, account, legacy)).jobId, legacyJob.id);
  assert.equal(store.read(legacyJob.id).model, undefined);
});

test('new and existing native targets complete in both directions and notify their exact source once', async () => {
  const store = openStore(':memory:');
  const existing = randomUUID();
  const inputs = [request('antigravity', { title: 'Codex task' }), request('codex', { title: 'Antigravity task' }), request('codex', { chatId: existing })];
  const jobs = inputs.map(input => store.submit(input));
  const events = [];
  const desktop = {
    creationRequestHash: () => 'a'.repeat(64),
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
  assert.equal(sends, 1);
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

test('Codex creation recovery checks the original receipt before scanning and binds the verified turn', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const job = store.submit({ ...request('antigravity', { title: 'Recover me' }, 'inline'), model: 'fixture-model', effort: 'xhigh' });
  const threadId = randomUUID();
  const turnId = randomUUID();
  const calls = [];
  let receiptStatus = 'pending';
  const desktop = await codexDesktop((operation, args, options) => {
    calls.push({ operation, args, receiptId: options.creationReceiptId, hash: store.read(job.id).creationRequestHash });
    if (operation === 'create_thread') throw new Error('reply lost');
    if (operation === 'get_creation_receipt') {
      if (['pending', 'missing'].includes(receiptStatus)) return { status: receiptStatus };
      if (receiptStatus === 'failed') return { status: 'failed', error: { message: 'Return validation failed after send' } };
      return { status: 'completed', result: { threadId, hostId: link.codex.hostId, firstTurn: { id: turnId } } };
    }
    if (operation === 'list_threads') return { threads: [] };
    const row = codexThread(threadId);
    if (receiptStatus === 'wrongScope') row.projectId = randomUUID();
    return { thread: row, turns: [finalTurn(turnId, 'original result')] };
  });
  await workOnce(store, desktop, link);
  const created = calls.shift();
  assert.equal(created.operation, 'create_thread');
  assert.equal(created.receiptId, job.id);
  assert.equal(created.args.model, 'fixture-model');
  assert.equal(created.args.thinking, 'xhigh');
  assert.equal(created.hash, digest(created.args));
  assert.equal(store.read(job.id).state, 'delivery_unknown');

  for (receiptStatus of ['pending', 'missing', 'failed', 'wrongScope', 'completed']) {
    now += 4000;
    await workOnce(store, desktop, link);
    const recovered = store.read(job.id);
    assert.equal(calls[0].operation, 'get_creation_receipt');
    assert.deepEqual(calls[0].args, { receiptId: job.id, requestHash: created.hash });
    assert.equal(calls.some(call => call.operation === 'create_thread'), false);
    if (receiptStatus === 'completed') {
      assert.equal(recovered.state, 'completed');
      assert.equal(recovered.targetChatId, threadId);
      assert.equal(recovered.nativeTurnId, turnId);
      assert.equal(recovered.result, 'original result');
      assert.equal(recovered.recovered, true);
      assert.equal(calls.some(call => call.operation === 'list_threads'), false);
    } else {
      assert.equal(recovered.state, 'delivery_unknown');
      assert.equal(recovered.targetChatId, undefined);
      assert.equal(calls.at(-1).operation, 'list_threads');
      if (receiptStatus === 'failed') assert.equal(recovered.diagnostic.code, 'CREATION_RECEIPT_FAILED');
      if (receiptStatus === 'wrongScope') assert.equal(recovered.diagnostic.code, 'CHAT_OUT_OF_SCOPE');
    }
    calls.length = 0;
  }
});

test('a missing receipt falls back to the exact task marker, and Codex follow-ups transmit options', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const job = store.submit(request('antigravity', { title: 'Find by marker' }, 'inline'));
  store.update(job, 'delivery_unknown', { creationRequestHash: 'a'.repeat(64) });
  const row = codexThread(randomUUID());
  const turnId = randomUUID();
  let followUpArgs;
  const desktop = await codexDesktop((operation, args) => {
    if (operation === 'get_creation_receipt') return { status: 'missing' };
    if (operation === 'list_threads') return { threads: [row] };
    if (operation === 'send_message_to_thread') {
      followUpArgs = args;
      return { threadId: row.id, turnId: randomUUID() };
    }
    assert.equal(operation, 'read_thread');
    const turn = finalTurn(turnId, 'result from marker');
    turn.items.unshift({ type: 'userMessage', content: [{ type: 'text', text: taskMarker(job.id) }] });
    return { thread: row, turns: [turn] };
  });
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).nativeTurnId, turnId);
  assert.equal(store.read(job.id).result, 'result from marker');
  const input = { ...request('antigravity', { chatId: row.id }, 'inline'), model: ' a-model ', effort: 'none' };
  store.heartbeat(link.id);
  const next = await submitJob(store, desktop, link, input.origin, input.account, input);
  assert.equal(store.read(next.jobId).model, 'a-model');
  assert.equal((await submitJob(store, desktop, link, input.origin, input.account, { ...input, model: 'a-model' })).jobId, next.jobId);
  await assert.rejects(submitJob(store, desktop, link, input.origin, input.account, { ...input, model: ' ' }), { code: 'INVALID_MODEL' });
  await workOnce(store, desktop, link);
  assert.equal(store.read(next.jobId).state, 'accepted');
  assert.equal(followUpArgs.model, 'a-model');
  assert.equal(followUpArgs.thinking, 'none');
});

test('account verification failure after a native write leaves delivery uncertain', async t => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const job = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  let sent = false;
  const desktop = await codexDesktop((operation, args) => {
    if (operation === 'read_thread') return { thread: codexThread(args.threadId) };
    assert.equal(operation, 'send_message_to_thread');
    sent = true;
    return { threadId: args.threadId, turnId: randomUUID() };
  }, () => {
    if (sent) throw Object.assign(new Error('Account changed'), { code: 'BRIDGE_ACCOUNT_CHANGED', deliveryState: 'not_sent' });
  });
  await workOnce(store, desktop, link);
  const current = store.read(job.id);
  assert.equal(sent, true);
  assert.equal(current.state, 'delivery_unknown');
  assert.equal(current.diagnostic.code, 'BRIDGE_ACCOUNT_CHANGED');
  assert.match(current.diagnostic.reason, /after dispatch/);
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
        appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ operation, args }) + '\\n');
        if (operation === 'list_projects') {
          const projects = process.env.PROJECT_BRIDGE_TEST_MISSING_PROJECT === '1'
            ? [] : ${JSON.stringify([{ projectId, hostId, projectKind: 'remote', path: root },
              { projectId: randomUUID(), hostId: 'remote-wsl:Other', projectKind: 'remote', path: root },
              { projectId: randomUUID(), hostId, projectKind: 'local', path: root }])};
          if (projects.length && process.env.PROJECT_BRIDGE_TEST_PROJECT_PATH) projects[0].path = process.env.PROJECT_BRIDGE_TEST_PROJECT_PATH;
          return { result: { projects } };
        }
        if (operation === 'read_thread') return { result: { ...${JSON.stringify(snapshot)}, page: { nextCursor: args.cursor } } };
        if (operation === 'list_threads') return { result: ${JSON.stringify(rawInventory)} };
        if (operation === 'get_creation_receipt') {
          const result = ${JSON.stringify(createReceipt)};
          if (process.env.PROJECT_BRIDGE_TEST_WRONG_HOST === '1') result.hostId = 'remote-wsl:Other';
          return { result: { status: 'completed', result } };
        }
        if (args.prompt === 'uncertain') throw Object.assign(new Error('lost receipt'), { sent: false, reachedCompanion: true });
        return { result: operation === 'create_thread' ? ${JSON.stringify(createReceipt)} : ${JSON.stringify(sendReceipt)} };
      }
    }
  `);
  const gateway = fileURLToPath(new URL('../src/wsl-native.mjs', import.meta.url));
  const options = args => ({
    env: { ...process.env, PROJECT_BRIDGE_UPSTREAM: folder, PROJECT_BRIDGE_TEST_MISSING_PROJECT: '0', PROJECT_BRIDGE_TEST_WRONG_HOST: '0' },
    windowsHide: true, encoding: 'utf8',
    input: JSON.stringify({ account, hostId, projectId, root, receiptId: randomUUID(), args })
  });
  const invoke = (operation, args) => JSON.parse(execFileSync(process.execPath, [gateway, operation], options(args)));
  const takeTrace = () => {
    const calls = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    writeFileSync(trace, '');
    return calls;
  };
  const sendArgs = { threadId, prompt: 'task', model: 'fixture-model', thinking: 'xhigh' };
  const createArgs = { title: 'Test', prompt: 'task', target: { type: 'project', projectId, environment: { type: 'local' } }, thinking: 'xhigh' };
  const receiptArgs = { receiptId: randomUUID(), requestHash: digest(createArgs) };
  const checkTrace = (operations, lastArgs) => {
    const calls = takeTrace();
    assert.deepEqual(calls.map(call => call.operation), operations);
    if (lastArgs) assert.deepEqual(calls.at(-1).args, lastArgs);
  };
  assert.deepEqual(invoke('send_message_to_thread', sendArgs), sendReceipt);
  checkTrace(['list_projects', 'read_thread', 'send_message_to_thread'], sendArgs);
  assert.deepEqual(invoke('create_thread', createArgs), createReceipt);
  checkTrace(['list_projects', 'create_thread'], createArgs);
  assert.deepEqual(invoke('get_creation_receipt', receiptArgs), { status: 'completed', result: createReceipt });
  const receiptTrace = takeTrace();
  assert.deepEqual(receiptTrace.map(call => call.operation), ['list_projects', 'get_creation_receipt', 'read_thread']);
  assert.deepEqual(receiptTrace[1].args, receiptArgs);
  const mismatched = options(receiptArgs);
  mismatched.env.PROJECT_BRIDGE_TEST_WRONG_HOST = '1';
  const wrongHost = spawnSync(process.execPath, [gateway, 'get_creation_receipt'], mismatched);
  assert.equal(wrongHost.status, 1);
  assert.equal(JSON.parse(wrongHost.stderr).code, 'WSL_CREATION_SCOPE');
  checkTrace(['list_projects', 'get_creation_receipt']);
  assert.deepEqual(invoke('read_thread', { threadId, turnLimit: 5, cursor: 'next-page' }).page, { nextCursor: 'next-page' });
  checkTrace(['list_projects', 'read_thread']);
  assert.deepEqual(invoke('list_threads', {}), { threads: [snapshot.thread], pinnedThreads: [], truncated: true });
  checkTrace(['list_projects', 'list_threads']);
  const missing = options(createArgs);
  missing.env.PROJECT_BRIDGE_TEST_MISSING_PROJECT = '1';
  const rejected = spawnSync(process.execPath, [gateway, 'create_thread'], missing);
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stderr).code, 'WSL_PROJECT_SCOPE');
  checkTrace(['list_projects']);
  const uncertain = spawnSync(process.execPath, [gateway, 'send_message_to_thread'], options({ threadId, prompt: 'uncertain' }));
  assert.equal(uncertain.status, 1);
  assert.equal(JSON.parse(uncertain.stderr).deliveryState, 'unknown');
  checkTrace(['list_projects', 'read_thread', 'send_message_to_thread']);
  const discover = (operation, args, host = hostId) => {
    const request = options(args);
    request.input = JSON.stringify({ account, hostId: host, args });
    return spawnSync(process.execPath, [gateway, operation], request);
  };
  assert.deepEqual(JSON.parse(discover('list_projects', {}).stdout), { projects: [{ projectId, hostId, projectKind: 'remote', path: root }] });
  checkTrace(['list_projects']);
  assert.deepEqual(JSON.parse(discover('read_thread', { threadId, turnLimit: 5, includeOutputs: true }).stdout).thread, snapshot.thread);
  checkTrace(['read_thread'], { threadId, turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 16000 });
  assert.equal(JSON.parse(discover('read_thread', { threadId }, 'remote-wsl:Other').stderr).code, 'WSL_THREAD_SCOPE');
  checkTrace(['read_thread']);
  assert.equal(JSON.parse(discover('send_message_to_thread', sendArgs).stderr).code, 'INVALID_WSL_REQUEST');
  const savedPath = '/home/bridge-tests/project-alias';
  const aliased = options(sendArgs);
  aliased.input = JSON.stringify({ ...JSON.parse(aliased.input), projectPath: savedPath });
  aliased.env.PROJECT_BRIDGE_TEST_PROJECT_PATH = savedPath;
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [gateway, 'send_message_to_thread'], aliased)), sendReceipt);
  checkTrace(['list_projects', 'read_thread', 'send_message_to_thread'], sendArgs);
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
  now = store.read(queued.id).retryAt;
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

test('only unbound delivery retains the hard reconciliation deadline', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const first = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  const second = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  store.update(first, 'delivery_unknown');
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

test('a bound job stays active for 15 minutes and recovers after a longer-than-two-minute outage', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const job = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  const turnId = randomUUID();
  store.update(job, 'accepted', { targetChatId: job.target.chatId, nativeTurnId: turnId });
  assert.equal(Object.hasOwn(publicJob(store.read(job.id)), 'observationState'), false);
  let observed = 'running';
  let reads = 0;
  const desktop = { validateLink: async () => {}, async observe(_link, _provider, _chat, _marker, _account, id) {
    assert.equal(id, turnId);
    reads++;
    if (observed === 'offline') throw Object.assign(new Error('relay offline'), { code: 'RELAY_TIMEOUT' });
    return { outcome: { state: observed, nativeTurnId: turnId, result: 'finished' }, active: observed !== 'completed' };
  } };
  await workOnce(store, desktop, link);
  const initial = store.read(job.id);
  now += 5000;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).seq, initial.seq);
  assert.equal(publicJob(store.read(job.id)).lastObservedAt, initial.lastObservedAt);
  for (let interval = 2; interval <= 180; interval++) {
    now += 5000;
    await workOnce(store, desktop, link);
  }
  const active = store.read(job.id);
  assert.equal(active.seq - initial.seq, 30);
  assert.equal(active.state, 'running');
  assert.equal(active.reconcileDeadline, null);
  assert.equal(active.lastObservedAt - initial.lastObservedAt, 15 * 60000);
  assert.equal(publicJob(active).observationState, 'ok');

  observed = 'offline';
  for (const delay of [4000, 8000, 15000, 30000, 30000, 30000, 30000]) {
    await workOnce(store, desktop, link);
    const unavailable = store.read(job.id);
    assert.equal(unavailable.state, 'running');
    assert.equal(unavailable.reconcileDeadline, null);
    assert.equal(unavailable.idleDeadline, null);
    assert.equal(unavailable.retryAt, now + delay);
    assert.equal(publicJob(unavailable).observationState, 'unavailable');
    assert.equal(unavailable.lastObservedAt, active.lastObservedAt);
    assert.equal(unavailable.workerDiagnostic.code, 'RELAY_TIMEOUT');
    const attemptedReads = reads;
    await workOnce(store, desktop, link);
    assert.equal(reads, attemptedReads);
    now += delay;
  }
  assert.ok(now - active.lastObservedAt > 120000);
  observed = 'needs_input';
  await workOnce(store, desktop, link);
  const recovered = store.read(job.id);
  assert.equal(recovered.state, 'needs_input');
  assert.equal(recovered.lastObservedAt, now);
  assert.equal(recovered.observationState, 'ok');
  assert.equal(recovered.workerDiagnostic, null);
  observed = 'offline';
  now++;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).retryAt, now + 4000);
  observed = 'completed';
  now += 4000;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).state, 'completed');
  assert.equal(store.read(job.id).result, 'finished');
});

test('a bound job needs a fresh idle grace after a failed observation', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const job = store.submit(request('antigravity', { chatId: randomUUID() }, 'inline'));
  store.update(job, 'accepted');
  let idle = true;
  const desktop = { validateLink: async () => {}, async observe() {
    if (!idle) throw new Error('read failed');
    return { idle: true };
  } };
  await workOnce(store, desktop, link);
  now = store.read(job.id).idleDeadline;
  idle = false;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).state, 'accepted');
  assert.equal(store.read(job.id).idleDeadline, null);
  now += 4000;
  idle = true;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).idleDeadline, now + 15000);
  now += 15000;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).state, 'unverified');
});

test('an unloaded Codex chat gives a bound turn an idle grace without masking its terminal result', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const store = openStore(':memory:');
  t.after(() => store.close());
  const target = { chatId: randomUUID() };
  const job = store.submit(request('antigravity', target, 'inline'));
  let turn = { id: randomUUID(), status: 'inProgress', items: [] };
  let status = 'notLoaded';
  store.update(job, 'running', { nativeTurnId: turn.id });
  const desktop = await codexDesktop((operation, args) => {
    assert.equal(operation, 'read_thread');
    assert.equal(args.threadId, target.chatId);
    return { thread: codexThread(target.chatId, { type: status }), turns: [turn] };
  });

  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).idleDeadline, now + 15000);
  now += 1000;
  status = 'active';
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).idleDeadline, null);

  status = 'notLoaded';
  await workOnce(store, desktop, link);
  now += 14999;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).state, 'running');
  now++;
  await workOnce(store, desktop, link);
  assert.equal(store.read(job.id).state, 'unverified');

  const next = store.submit(request('antigravity', target, 'inline'));
  const claimed = store.update(next, 'dispatching');
  assert.equal(claimed.state, 'dispatching');
  turn = finalTurn(randomUUID(), 'result on disk');
  store.update(claimed, 'accepted', { nativeTurnId: turn.id });
  await workOnce(store, desktop, link);
  assert.equal(store.read(next.id).state, 'completed');
  assert.equal(store.read(next.id).result, 'result on disk');
});

test('two link workers share a database claim for dispatches and result notifications', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const fixture = databaseFixture(t);
  const firstStore = fixture.open();
  const secondStore = fixture.open();
  const otherLink = { ...link, id: 'second-pair' };
  firstStore.addLink(link);
  secondStore.addLink(otherLink);
  const target = { chatId: randomUUID() };
  const first = firstStore.submit(request('antigravity', target, 'inline'));
  const notification = secondStore.submit({ ...request('codex', { chatId: randomUUID() }), linkId: otherLink.id,
    origin: { provider: 'codex', id: target.chatId } });
  secondStore.update(notification, 'completed', { returnState: 'pending' });
  const next = secondStore.submit({ ...request('antigravity', { chatId: target.chatId.toUpperCase() }, 'inline'), linkId: otherLink.id });
  const sending = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const sends = [];
  const desktop = {
    validateLink: async () => {},
    async send(_link, _provider, chat, prompt) {
      sends.push(prompt.split('\n')[0]);
      if (prompt.startsWith(taskMarker(first.id))) {
        sending.resolve();
        await reply.promise;
      }
      return { chatId: chat.chatId, nativeTurnId: randomUUID() };
    },
    async observe() { return { outcome: { state: 'completed' } }; }
  };
  const firstPass = workOnce(firstStore, desktop, link);
  await sending.promise;
  try {
    await workOnce(secondStore, desktop, otherLink);
    assert.deepEqual(sends, [taskMarker(first.id)]);
    assert.equal(secondStore.read(next.id).state, 'queued');
    assert.equal(secondStore.read(notification.id).returnState, 'pending');
    assert.equal(secondStore.read(notification.id).retryAt, now + 4000);
  } finally { reply.resolve(); await firstPass; }

  await workOnce(firstStore, desktop, link);
  now += 4000;
  await workOnce(secondStore, desktop, otherLink);
  assert.deepEqual(sends, [taskMarker(first.id), returnMarker(notification.id)]);
  assert.equal(secondStore.read(next.id).state, 'queued');
  await workOnce(secondStore, desktop, otherLink);
  assert.equal(secondStore.read(notification.id).returnState, 'delivered');
  now += 4000;
  await workOnce(secondStore, desktop, otherLink);
  assert.deepEqual(sends, [taskMarker(first.id), returnMarker(notification.id), taskMarker(next.id)]);
  assert.equal(secondStore.read(next.id).state, 'accepted');
});

test('legacy migration backfills all in-flight dispatch and notification claims, including collisions', t => {
  const fixture = databaseFixture(t);
  const legacy = new DatabaseSync(fixture.file);
  const remoteLink = { ...link, codex: { ...link.codex, hostId: 'remote-wsl:Ubuntu' } };
  const remoteLink2 = { ...remoteLink, id: 'other-ubuntu-pair' };
  const target = { chatId: randomUUID() };
  const inflight = request('antigravity', target, 'inline');
  const returning = { ...request('codex', { chatId: randomUUID() }), linkId: remoteLink2.id,
    origin: { provider: 'codex', id: target.chatId } };
  const first = randomUUID();
  const second = randomUUID();
  try {
    legacy.exec(`CREATE TABLE links (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, link TEXT NOT NULL, origin TEXT NOT NULL, request TEXT NOT NULL,
        state TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(link, origin, request));`);
    const addLink = legacy.prepare('INSERT INTO links VALUES (?, ?)');
    for (const pair of [remoteLink, remoteLink2]) addLink.run(pair.id, JSON.stringify(pair));
    const addJob = legacy.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, 3, ?)');
    for (const [id, input, state, changes] of [[first, inflight, 'running', { nativeTurnId: 'live-turn', returnState: 'not_started' }],
      [second, returning, 'completed', { returnState: 'unknown' }]]) {
      const fingerprint = digest([input.target, input.prompt, input.returnMode, input.account]);
      addJob.run(id, input.linkId, input.origin.provider + ':' + input.origin.id, input.requestId, state,
        JSON.stringify({ ...input, ...changes, fingerprint }));
    }
  } finally { legacy.close(); }

  const store = fixture.open();
  assert.equal(store.existingRequest(inflight).id, first);
  assert.equal(store.read(first).seq, 3);
  const queued = store.submit({ ...request('antigravity', target, 'inline'), linkId: remoteLink2.id });
  assert.equal(store.update(queued, 'dispatching'), null);
  store.update(store.read(first), 'completed');
  const reopened = fixture.open();
  assert.equal(reopened.update(queued, 'dispatching'), null);
  reopened.update(reopened.read(second), 'completed', { returnState: 'delivered' });
  assert.equal(store.update(queued, 'dispatching').state, 'dispatching');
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
