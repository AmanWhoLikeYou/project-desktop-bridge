import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { defaultRoot, upstream, upstreamName } from '../src/upstream.mjs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const pinned = manifest.dependencies[upstreamName];
const root = defaultRoot();
const installed = JSON.parse(readFileSync(path.join(root, 'package.json'))).version;

// Use the actual npm relay client against an isolated desktop stand-in. No
// desktop, project, credentials or live relay endpoint is used by this test.
test('pinned relay recovers stalled reads once and never replays an uncertain send', {
  skip: installed === pinned ? false : 'Requires the pinned npm package ' + pinned,
  timeout: 12000
}, async t => {
  const { native } = await upstream(root).relay();
  const socketPath = process.platform === 'win32'
    ? '\\\\.\\pipe\\pdb-test-' + randomUUID() : path.join(tmpdir(), 'pdb-' + randomUUID());
  const client = new native.NativeToolsClient({ socketPath, timeoutMs: 1800 });
  const events = [];
  const sockets = [];
  let deferredSend;
  const server = createServer(socket => {
    const connection = sockets.push(socket);
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (buffer.length < size + 4) break;
        const { id, params } = JSON.parse(buffer.subarray(4, size + 4));
        buffer = buffer.subarray(size + 4);
        events.push([connection, params.tool]);
        const answer = () => {
          const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { connection } }));
          const header = Buffer.alloc(4);
          header.writeUInt32LE(body.length);
          socket.write(Buffer.concat([header, body]));
        };
        if (params.tool === 'send_message_to_thread') {
          if (connection === 1) deferredSend = answer;
          continue;
        }
        // Stall one thread lookup, then a project lookup on the replacement.
        if (connection === 1 && params.tool === 'read_thread') continue;
        if (connection === 2 && params.tool === 'list_projects') continue;
        answer();
        if (connection === 2) deferredSend();
      }
    });
  });
  t.after(() => {
    client.close();
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  server.listen(socketPath);
  await once(server, 'listening');
  const dispatch = (operation, args = {}) => client.dispatchDesktop({
    executorThreadId: 'fixture', operation, arguments: args
  });
  const send = () => dispatch('send_message_to_thread', { threadId: 'fixture-chat', prompt: 'test' });
  await dispatch('list_projects');
  const [sent, read] = await Promise.all([send(), dispatch('read_thread', { threadId: 'fixture-chat' })]);
  assert.equal(sent.connection, 1);
  assert.equal(read.connection, 2);
  assert.equal((await dispatch('list_projects')).connection, 3);
  await assert.rejects(send(), { code: 'NATIVE_DELIVERY_UNCONFIRMED' });
  assert.deepEqual(events, [
    [1, 'list_projects'], [1, 'send_message_to_thread'], [1, 'read_thread'],
    [2, 'read_thread'], [2, 'list_projects'], [3, 'list_projects'], [3, 'send_message_to_thread']
  ]);
});
