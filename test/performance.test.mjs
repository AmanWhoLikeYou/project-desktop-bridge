import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWindowsProcessGuard } from '../src/desktop.mjs';
import { createSidecarMaintenance, openStore } from '../src/store.mjs';
import { createWslPathResolver } from '../src/wsl.mjs';

function processFixture() {
  const appPid = process.pid + 4;
  const firstPid = appPid + 4;
  const secondPid = firstPid + 4;
  const records = new Map([
    [process.pid, { pid: process.pid, processStart: '400' }],
    [appPid, { pid: appPid, parentPid: 0, processStart: '100', image: 'C:\\AG\\Antigravity.exe' }],
    [firstPid, { pid: firstPid, parentPid: appPid, processStart: '200', image: 'C:\\AG\\resources\\bin\\language_server.exe' }],
    [secondPid, { pid: secondPid, parentPid: appPid, processStart: '300', image: 'C:\\AG\\resources\\bin\\language_server.exe' }]
  ]);
  const fixture = { appPid, firstPid, secondPid, records, parentPid: firstPid, time: 0, calls: [], failSnapshot: false };
  fixture.guard = createWindowsProcessGuard(async ({ parentPid }) => {
    fixture.calls.push(['ancestry', parentPid]);
    const parent = records.get(parentPid);
    return [{ ...parent }, { ...records.get(parent.parentPid) }];
  }, {
    getParentPid: () => fixture.parentPid,
    clock: () => fixture.time,
    async run(_exe, args) {
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      const ids = /^\$ids = @\(([\d,]+)\)$/m.exec(script)[1].split(',').map(Number);
      const includePaths = script.includes('$images =');
      fixture.calls.push([includePaths ? 'images' : 'liveness', ...ids]);
      if (fixture.failSnapshot) throw new Error('process inspection unavailable');
      const live = ids.map(pid => records.get(pid)).filter(Boolean).map(({ pid, processStart }) => ({ pid, processStart }));
      if (includePaths && fixture.reusedDuringInspection) live[0].processStart = '275';
      return { stdout: JSON.stringify({ live, ...(includePaths ? { images: ids.map(pid => records.get(pid)).filter(Boolean) } : {}) }) };
    }
  });
  return fixture;
}

test('the Windows process cache checks live start times on a hit and expires without sliding', async () => {
  const fixture = processFixture();
  const { guard, calls, firstPid, appPid } = fixture;
  await guard();
  fixture.time = 44999;
  await guard();
  fixture.time = 45000;
  await guard();
  assert.deepEqual(calls, [
    ['ancestry', firstPid], ['images', firstPid, appPid, process.pid],
    ['liveness', firstPid, appPid],
    ['ancestry', firstPid], ['images', firstPid, appPid, process.pid]
  ]);
});

test('a different parent invalidates the Windows cache and a reused PID cannot adopt the MCP child', async () => {
  const fixture = processFixture();
  const { guard, calls, firstPid, secondPid, appPid, records } = fixture;
  await guard();
  fixture.parentPid = secondPid;
  await guard();
  assert.deepEqual(calls.splice(0), [
    ['ancestry', firstPid], ['images', firstPid, appPid, process.pid],
    ['ancestry', secondPid], ['images', secondPid, appPid, process.pid]
  ]);
  records.get(secondPid).processStart = '500';
  await assert.rejects(guard(), { code: 'SENDER_UNVERIFIED', message: 'Antigravity host ancestry changed' });
  assert.deepEqual(calls, [['liveness', secondPid, appPid], ['ancestry', secondPid], ['images', secondPid, appPid, process.pid]]);
});

test('cold Windows inspection rejects an unstable chain or wrong executable and keeps no failed evidence', async () => {
  const fixture = processFixture();
  const { guard, calls, firstPid, appPid, records } = fixture;
  fixture.reusedDuringInspection = true;
  await assert.rejects(guard(), { code: 'SENDER_UNVERIFIED', message: 'Antigravity host ancestry changed' });
  fixture.reusedDuringInspection = false;
  const app = records.get(appPid);
  const image = app.image;
  app.image = 'C:\\Unrelated\\Antigravity.exe';
  await assert.rejects(guard(), { code: 'SENDER_UNVERIFIED' });
  app.image = image;
  await guard();
  fixture.failSnapshot = true;
  await assert.rejects(guard(), { code: 'SENDER_UNVERIFIED' });
  fixture.failSnapshot = false;
  await guard();
  assert.deepEqual(calls.map(([kind]) => kind),
    ['ancestry', 'images', 'ancestry', 'images', 'ancestry', 'images', 'liveness', 'ancestry', 'images']);
  assert.equal(calls.at(-1)[1], firstPid);
});

test('the WSL path resolver coalesces in-flight translations and keys results by host and script', async () => {
  const calls = [];
  const resolve = createWslPathResolver(async (command, args) => {
    calls.push([command, args]);
    return { stdout: `C:\\Fixture\\${path.posix.basename(args[1])}\r\n` };
  });
  const script = '/bridge/wsl-native.mjs';
  assert.deepEqual(await Promise.all([resolve('remote-wsl:Ubuntu', script), resolve('remote-wsl:Ubuntu', script)]),
    ['C:\\Fixture\\wsl-native.mjs', 'C:\\Fixture\\wsl-native.mjs']);
  await resolve('remote-wsl:Ubuntu', script);
  await resolve('remote-wsl:Debian', script);
  await resolve('remote-wsl:Ubuntu', '/other/wsl-native.mjs');
  assert.deepEqual(calls, [
    ['/usr/bin/wslpath', ['-w', script]], ['/usr/bin/wslpath', ['-w', script]],
    ['/usr/bin/wslpath', ['-w', '/other/wsl-native.mjs']]
  ]);
});

test('a failed or malformed WSL translation can be retried', async () => {
  let calls = 0;
  const resolve = createWslPathResolver(async () => {
    if (++calls === 1) throw new Error('interop unavailable');
    if (calls === 2) return { stdout: 'relative' };
    return { stdout: 'C:\\Fixture\\wsl-native.mjs\n' };
  });
  await assert.rejects(resolve('remote-wsl:Ubuntu', '/bridge/wsl-native.mjs'), /interop unavailable/);
  await assert.rejects(resolve('remote-wsl:Ubuntu', '/bridge/wsl-native.mjs'), { code: 'WSL_GATEWAY_PATH' });
  await resolve('remote-wsl:Ubuntu', '/bridge/wsl-native.mjs');
  await resolve('remote-wsl:Ubuntu', '/bridge/wsl-native.mjs');
  assert.equal(calls, 3);
});

test('sidecar maintenance writes its initial heartbeat, throttles more writes, and checkpoints every five minutes', () => {
  let now = 1000;
  const heartbeats = [];
  const checkpoints = [];
  const maintain = createSidecarMaintenance({
    heartbeat: id => heartbeats.push([id, now]),
    checkpointWal: () => checkpoints.push(now)
  }, 'pair', () => now);
  maintain();
  now = 2500;
  maintain();
  now = 12999;
  maintain();
  now = 13000;
  maintain();
  assert.deepEqual(heartbeats, [['pair', 1000], ['pair', 13000]]);
  assert.deepEqual(checkpoints, []);
  now = 301000;
  maintain();
  maintain();
  now = 600999;
  maintain();
  now = 601000;
  maintain();
  assert.deepEqual(heartbeats, [['pair', 1000], ['pair', 13000], ['pair', 301000], ['pair', 600999]]);
  assert.deepEqual(checkpoints, [301000, 601000]);
});

test('a passive checkpoint can partially progress with a concurrent reader and finish afterward', t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'project-bridge-wal-'));
  const file = path.join(folder, 'bridge.sqlite');
  const store = openStore(file);
  const reader = new DatabaseSync(file, { readOnly: true });
  t.after(() => {
    reader.close();
    store.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
    rmdirSync(folder);
  });
  store.heartbeat('pair');
  reader.exec('BEGIN');
  assert.ok(reader.prepare('SELECT observed FROM workers WHERE id = ?').get('pair').observed);
  store.addLink({ id: 'pair' });
  const partial = store.checkpointWal();
  assert.equal(partial.busy, 0);
  assert.ok(partial.checkpointed < partial.log);
  reader.exec('COMMIT');
  const finished = store.checkpointWal();
  assert.equal(finished.log, finished.checkpointed);
});
