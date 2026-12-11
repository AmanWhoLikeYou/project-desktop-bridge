import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { upstream } from '../src/upstream.mjs';

function temp(t) {
  const parent = realpathSync.native(tmpdir());
  const root = mkdtempSync(path.join(parent, 'project-bridge-upstream-'));
  t.after(() => {
    assert.equal(path.dirname(realpathSync.native(root)), parent);
    rmSync(root, { recursive: true });
  });
  return root;
}

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function upstreamFixture(root, version, broken = false) {
  write(path.join(root, 'package.json'), JSON.stringify({ version }));
  const modules = {
    'native-relay': 'export class NativeDesktopRelay { ' + (broken ? '' : 'requestDesktop() {}') +
      ' } export function desktopTaskSocketPath() {} export function accountRelaySocketPath() {}',
    'native-creation-receipts': 'export function creationRequestHash() {}',
    'bridge-account-context': 'export function readBridgeAccounts() {} export function requireBridgeAccounts() {} export function assertAccountIdentity() {}',
    'codex-sender-context': 'export function readCodexSenderContext() {} export function resolveCodexSenderContext() {}',
    'antigravity-sender-context': 'export function readAntigravityConfigurationJson() {}',
    'claude-sender-context': 'export function readProcessAncestry() {}',
    'antigravity-sidecar': 'export function createAntigravityParentGuard() {}'
  };
  for (const [file, body] of Object.entries(modules)) write(path.join(root, 'src', file + '.mjs'), body);
}

function sdkFixture(root, label) {
  const base = path.join(root, 'node_modules', '@modelcontextprotocol', 'sdk');
  write(path.join(base, 'package.json'), JSON.stringify({
    name: '@modelcontextprotocol/sdk', exports: { './server/mcp.js': './mcp.mjs', './server/stdio.js': './stdio.mjs' }
  }));
  write(path.join(base, 'mcp.mjs'), 'export class McpServer { static origin = ' + JSON.stringify(label) + '; registerTool() {} connect() {} }');
  write(path.join(base, 'stdio.mjs'), 'export class StdioServerTransport { static origin = ' + JSON.stringify(label) + '; start() {} send() {} close() {} }');
}

function zodFixture(root, label, broken = false) {
  const base = path.join(root, 'node_modules', 'zod');
  write(path.join(base, 'package.json'), JSON.stringify({ name: 'zod', exports: './index.mjs' }));
  write(path.join(base, 'index.mjs'), 'export const z = { origin: ' + JSON.stringify(label) +
    ', string() {}, number() {}, union() {}, enum() {}' + (broken ? '' : ', strictObject() {}') + ' };');
}

test('upstream accepts compatible 2.x versions and validates the adapter methods', async t => {
  const root = temp(t);
  const installed = path.join(root, '2.7.9');
  upstreamFixture(installed, '2.7.9');
  const adapter = upstream(installed);
  const modules = await adapter.desktop();
  assert.equal(typeof modules.native.NativeDesktopRelay.prototype.requestDesktop, 'function');
  assert.equal(typeof modules.creationReceipts.creationRequestHash, 'function');
  assert.equal(typeof modules.codexSender.resolveCodexSenderContext, 'function');
  assert.equal((await adapter.relay()).accounts, modules.accounts);
  assert.equal(typeof (await adapter.sidecar()).createAntigravityParentGuard, 'function');

  for (const version of ['2.7.7', '2.8.0-beta.1', '3.0.0']) {
    const fixture = path.join(root, version);
    upstreamFixture(fixture, version);
    assert.throws(() => upstream(fixture), { code: 'UPSTREAM_VERSION' });
  }
  const build = path.join(root, 'newer');
  upstreamFixture(build, '2.10.0+build.5');
  assert.equal(typeof (await upstream(build).relay()).accounts.assertAccountIdentity, 'function');
  const malformed = path.join(root, 'missing-method');
  upstreamFixture(malformed, '2.7.9', true);
  await assert.rejects(upstream(malformed).desktop(), { code: 'UPSTREAM_INCOMPATIBLE', message: /NativeDesktopRelay\.prototype\.requestDesktop/ });
  const missing = path.join(root, 'missing-module');
  write(path.join(missing, 'package.json'), '{"version":"2.8.0"}');
  await assert.rejects(upstream(missing).relay(), { code: 'UPSTREAM_INCOMPATIBLE' });
  const malformedReceipt = path.join(root, 'missing-receipt-hash');
  upstreamFixture(malformedReceipt, '2.7.9');
  write(path.join(malformedReceipt, 'src', 'native-creation-receipts.mjs'), 'export const creationRequestHash = 0;');
  await assert.rejects(upstream(malformedReceipt).desktop(), { code: 'UPSTREAM_INCOMPATIBLE', message: /creationRequestHash/ });
});

test('MCP dependencies resolve locally first and can fall back individually to the upstream package', t => {
  const root = temp(t);
  const project = path.join(root, 'standalone');
  const fixture = path.join(root, 'upstream');
  mkdirSync(path.join(project, 'src'), { recursive: true });
  for (const file of ['config.mjs', 'upstream.mjs']) {
    copyFileSync(new URL('../src/' + file, import.meta.url), path.join(project, 'src', file));
  }
  upstreamFixture(fixture, '2.7.9');
  sdkFixture(fixture, 'upstream');
  zodFixture(fixture, 'upstream');
  const script = [
    'const { upstream } = await import(process.env.BRIDGE_TEST_ADAPTER);',
    'try {',
    '  const { McpServer, StdioServerTransport, z } = await upstream(process.env.BRIDGE_TEST_UPSTREAM).mcp();',
    '  console.log(JSON.stringify([McpServer.origin, StdioServerTransport.origin, z.origin]));',
    '} catch (error) { console.log(JSON.stringify({ code: error.code, message: error.message })); }'
  ].join('\n');
  const load = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', windowsHide: true, env: {
      ...process.env, BRIDGE_TEST_ADAPTER: pathToFileURL(path.join(project, 'src', 'upstream.mjs')).href,
      BRIDGE_TEST_UPSTREAM: fixture
    }
  }));
  assert.deepEqual(load(), ['upstream', 'upstream', 'upstream']);
  zodFixture(project, 'local');
  assert.deepEqual(load(), ['upstream', 'upstream', 'local']);
  sdkFixture(project, 'local');
  assert.deepEqual(load(), ['local', 'local', 'local']);
  zodFixture(project, 'local', true);
  const incompatible = load();
  assert.equal(incompatible.code, 'UPSTREAM_INCOMPATIBLE');
  assert.match(incompatible.message, /z\.strictObject/);
});
