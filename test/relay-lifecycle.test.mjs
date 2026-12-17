import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultRoot, upstream } from '../src/upstream.mjs';
import { withDesktopRecovery } from '../src/relay-recovery.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

test('closing the last real MCP supervisor removes the accounts pipe while Desktop stays alive',
  { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
    const { native, accounts } = await upstream().relay();
    const home = mkdtempSync(path.join(tmpdir(), 'pdb-lifecycle-'));
    const previous = { ...process.env };
    t.after(() => {
      process.env = previous;
      rmSync(home, { recursive: true, force: true });
    });
    process.env.CODEX_BRIDGE_RUNTIME_CACHE ??= path.join(process.env.CODEX_HOME ?? path.join(homedir(), '.codex'), 'bridge-runtimes');
    process.env.CODEX_HOME = home;
    process.env.CODEX_RELAY_ID = randomUUID();
    const claims = Buffer.from(JSON.stringify({ sub: 'fixture' })).toString('base64url');
    writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt',
      tokens: { account_id: 'fixture', id_token: 'fixture.' + claims + '.fixture' } }));
    const accountContext = accounts.requireBridgeAccounts(accounts.readBridgeAccounts(), { providers: ['codex'] });
    const pipe = '\\\\.\\pipe\\LOCAL\\pdb-' + randomUUID();
    process.env.CODEX_NATIVE_RELAY_SOCKET = pipe;
    const env = { ...process.env, CODEX_NATIVE_RELAY_SOCKET: pipe, CODEX_APP_TOOLS_PIPE_PATH: pipe + '-desktop' };
    const events = [];
    const desktop = createServer(socket => {
      socket.on('error', () => {});
      let buffer = Buffer.alloc(0);
      socket.on('data', chunk => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE()) {
          const end = 4 + buffer.readUInt32LE();
          const { id, params } = JSON.parse(buffer.subarray(4, end));
          buffer = buffer.subarray(end);
          events.push(params.tool);
          if (params.tool === 'send_message_to_thread') return socket.destroy();
          const structuredContent = params.tool === 'create_thread'
            ? { threadId: randomUUID(), hostId: 'local' } : { projects: [] };
          const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { success: true, structuredContent } }));
          const header = Buffer.alloc(4);
          header.writeUInt32LE(body.length);
          socket.write(Buffer.concat([header, body]));
        }
      });
    });
    desktop.listen(env.CODEX_APP_TOOLS_PIPE_PATH);
    await once(desktop, 'listening');
    t.after(() => desktop.close());
    const child = spawn(process.execPath, ['scripts/native-relay.mjs', defaultRoot()], { env, windowsHide: true });
    const closed = once(child, 'close');
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let log = '';
    child.stderr.on('data', data => { log += data; });
    child.stdout.resume();
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } }) + '\n');
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const client = new native.NativeDesktopRelay({ env });
    const read = () => client.requestDesktop('list_projects', {}, { accountContext, timeoutMs: 1200 });
    let initial;
    for (let i = 0; i < 300 && child.exitCode === null; i++) {
      initial = await read().catch(e => e);
      if (initial.code !== 'RELAY_UNREACHABLE') break;
      await delay(100);
    }
    assert.deepEqual(initial?.result, { projects: [] }, log + String(initial));
    t.diagnostic('before EOF: list_projects OK');
    child.stdin.end();
    assert.equal((await closed)[0], 0, log);
    assert.ok(desktop.listening);
    await assert.rejects(read(), e => {
      t.diagnostic('after EOF: ' + e.code + ' ' + e.message);
      return e.code === 'RELAY_UNREACHABLE' && e.sent === false && /connect ENOENT .*accounts-v2/.test(e.message);
    });
    const fixed = withDesktopRecovery(native, async () => env.CODEX_APP_TOOLS_PIPE_PATH);
    const result = await fixed.requestDesktop('list_projects', {}, { accountContext });
    assert.deepEqual(result.result, { projects: [] });
    t.diagnostic('after EOF with recovery: list_projects OK');
    await assert.rejects(fixed.requestDesktop('list_projects', {}, {
      accountContext: { codex: 'a'.repeat(64) }
    }), { code: 'BRIDGE_ACCOUNT_CHANGED' });
    const target = { type: 'project', projectId: randomUUID(), environment: { type: 'local' } };
    const create = { prompt: '你好', title: 'fixture', target };
    const options = { accountContext, creationReceiptId: randomUUID() };
    const created = await fixed.requestDesktop('create_thread', create, options);
    assert.ok(created.result.threadId);
    const { creationRequestHash } = await upstream().receipts();
    const receipt = await fixed.requestDesktop('get_creation_receipt', {
      receiptId: options.creationReceiptId, requestHash: creationRequestHash(create)
    }, { accountContext });
    assert.equal(receipt.result.result.threadId, created.result.threadId);
    await assert.rejects(fixed.requestDesktop('create_thread', create, options));
    await assert.rejects(fixed.requestDesktop('send_message_to_thread',
      { prompt: 'fixture', threadId: created.result.threadId }, { accountContext }));
    assert.deepEqual(events, ['list_projects', 'list_projects', 'create_thread', 'send_message_to_thread']);
  });

test('recovery excludes uncertain delivery, access errors and preflight failures', async () => {
  const { native } = await upstream().relay();
  for (const failure of [
    { code: 'RELAY_UNREACHABLE', message: 'connect ENOENT', reachedCompanion: true },
    { code: 'RELAY_UNREACHABLE', message: 'connect EACCES', reachedCompanion: false, sent: false },
    { code: 'NATIVE_DELIVERY_UNCONFIRMED', message: 'connection lost' },
    { code: 'BRIDGE_ACCOUNT_CHANGED', message: 'account changed', sent: false }
  ]) {
    let attempts = 0;
    const client = withDesktopRecovery({ ...native, NativeDesktopRelay: class {
      async requestDesktop() { throw failure; }
    } }, async () => { attempts++; return null; });
    await assert.rejects(client.requestDesktop('send_message_to_thread', {}, {
      accountContext: { codex: 'a'.repeat(64) }
    }), error => error === failure);
    assert.equal(attempts, 0);
  }
});
