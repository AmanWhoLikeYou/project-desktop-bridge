import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { freshCatalog, refreshCatalog } from '../src/model-cache.mjs';
import { verifiedRejection, validationRejected } from '../src/creation-failure.mjs';

function cache(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'models_cache.json');
}

test('empty, invalid, future or expired catalogs require preflight', async t => {
  const file = cache(t);
  const now = Date.now();
  assert.equal(await freshCatalog(file), false);
  writeFileSync(file, '{');
  assert.equal(await freshCatalog(file), false);
  for (const age of [-1, 0, 299999, 300000, 301000]) {
    writeFileSync(file, JSON.stringify({ fetched_at: new Date(now - age), models: [{}] }));
    assert.equal(await freshCatalog(file, now), age >= 0 && age < 300000);
  }
});

for (const mode of ['fallback', 'stale', 'timeout']) {
  test('model preflight only reads models, with bounded wait: ' + mode, async t => {
    const file = cache(t);
    const calls = [];
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      kill() { this.killed = true; this.stdout.end(); } });
    child.stdin.on('data', chunk => {
      const { id, method } = JSON.parse(chunk);
      calls.push(method);
      if (mode === 'timeout' || id === undefined) return;
      if (id === 2 && mode === 'fallback') writeFileSync(file, JSON.stringify({ fetched_at: new Date(), models: [{}] }));
      child.stdout.write(JSON.stringify({ id, result: { data: [{}] } }) + '\n');
    });
    assert.equal(await refreshCatalog('fake', file, () => child, 150), mode === 'fallback');
    assert.equal(child.stdin.writableEnded, true);
    if (mode === 'timeout') assert.equal(child.killed, true);
    else assert.deepEqual(calls, ['initialize', 'initialized', 'model/list', 'model/list']);
  });
}

test('only an exact pre-creation rejection bound to account, executor, hash and project can be recovered', () => {
  const fault = { code: 'NATIVE_DISPATCH_FAILED', message: 'Native creation receipt binding mismatch' };
  const model = 'gpt-6.3-astra';
  const row = { state: 'failed', executorThreadId: 'executor', args: { model, thinking: 'high', target: { projectId: 'p' } },
    error: { code: fault.code, message: 'create_thread could not validate reasoning effort "high" for model "gpt-6.3-astra". Use a model and reasoning combination listed in the tool description, or omit thinking.' } };
  const native = { resolveRelayThreadId: () => ({ threadId: 'executor' }) };
  class NativeCreationReceipts {
    constructor(options) { assert.deepEqual(options.accountProviders, ['codex']); }
    read(id, accounts, hash) {
      assert.deepEqual([id, accounts, hash], ['id', { codex: 'a' }, 'hash']);
      return row;
    }
  }
  const check = project => verifiedRejection(fault, native, { NativeCreationReceipts }, 'a',
    { receiptId: 'id', requestHash: 'hash' }, project);
  assert.equal(check('p').status, 'failed');
  assert.equal(check('other'), undefined);
  assert.equal(validationRejected(row.error, model, 'low'), false);
  assert.equal(validationRejected({ ...row.error, message: row.error.message + ' unknown' }, model, 'high'), false);
  row.state = 'completed';
  assert.equal(check('p'), undefined);
  row.state = 'failed';
  row.executorThreadId = 'other';
  assert.equal(check('p'), undefined);
});
