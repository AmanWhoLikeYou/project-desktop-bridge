import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest, error, must, wslHost } from './config.mjs';

export const upstreamName = '@minhspark/codex-mcp-bridge';
export const runtimeHome = path.join(homedir(), '.local', 'share', 'project-desktop-bridge');
export function runtimeDirectory() {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  return path.join(runtimeHome, process.platform + '-' + process.arch + '-' + digest(lock).slice(0, 16));
}
export const packageRoot = directory => path.join(directory, 'node_modules', upstreamName);

const contracts = {
  companion: ['native-relay-companion', ['createRelayServers', 'handleRelayRequest']],
  native: ['native-relay', ['NativeDesktopRelay', 'NativeDesktopRelay.prototype.requestDesktop', 'desktopTaskSocketPath', 'accountRelaySocketPath']],
  creationReceipts: ['native-creation-receipts', ['creationRequestHash']],
  accounts: ['bridge-account-context', ['readBridgeAccounts', 'requireBridgeAccounts', 'assertAccountIdentity']],
  codexSender: ['codex-sender-context', ['readCodexSenderContext', 'resolveCodexSenderContext']],
  agConfig: ['antigravity-sender-context', ['readAntigravityConfigurationJson']],
  processEvidence: ['claude-sender-context', ['readProcessAncestry']],
  sidecar: ['antigravity-sidecar', ['createAntigravityParentGuard']]
};

export function defaultRoot() {
  if (process.env.PROJECT_BRIDGE_UPSTREAM) return process.env.PROJECT_BRIDGE_UPSTREAM;
  const managed = packageRoot(runtimeDirectory());
  if (existsSync(path.join(managed, 'package.json'))) return managed;
  const local = path.join(import.meta.dirname, '..', 'node_modules', upstreamName);
  if (existsSync(path.join(local, 'package.json'))) return local;
  const modules = wslHost ? path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules')
    : path.join(process.env.APPDATA || homedir(), 'npm', 'node_modules');
  return path.join(modules, upstreamName);
}

function compatibleVersion(version) {
  const match = typeof version === 'string' && /^2\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  return match && (BigInt(match[1]) > 7n || BigInt(match[1]) === 7n && BigInt(match[2]) >= 8n);
}

function checkInterface(module, label, methods) {
  for (const method of methods) {
    const value = method.split('.').reduce((target, name) => target?.[name], module);
    must(typeof value === 'function', 'UPSTREAM_INCOMPATIBLE', `${label} does not provide ${method}`);
  }
  return module;
}

function dependencyUrl(specifier, fallback) {
  try {
    return import.meta.resolve(specifier);
  } catch (cause) {
    if (cause.code !== 'ERR_MODULE_NOT_FOUND') throw cause;
    return pathToFileURL(fallback.resolve(specifier)).href;
  }
}

export function upstream(root = defaultRoot()) {
  const versionMessage = 'Install or select a stable codex-mcp-bridge version in the range >=2.7.8 <3.0.0';
  must(path.isAbsolute(root), 'UPSTREAM_VERSION', versionMessage);
  const manifest = path.join(root, 'package.json');
  let version;
  try {
    version = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')).version;
  } catch (cause) {
    throw Object.assign(error('UPSTREAM_VERSION', versionMessage, 'not_sent'), { cause });
  }
  must(compatibleVersion(version), 'UPSTREAM_VERSION', versionMessage);
  const fallback = createRequire(manifest);
  const isolated = root.startsWith(runtimeHome + path.sep);
  const modules = new Map();
  async function checkedImport(label, resolve, required) {
    let module;
    try {
      module = await import(resolve());
    } catch (cause) {
      throw Object.assign(error('UPSTREAM_INCOMPATIBLE', `Unable to load ${label}`, 'not_sent'), { cause });
    }
    return checkInterface(module, label, required);
  }
  function load(key) {
    if (!modules.has(key)) {
      const [name, required] = contracts[key];
      modules.set(key, checkedImport(`codex-mcp-bridge ${version} ${name}`,
        () => pathToFileURL(path.join(root, 'src', `${name}.mjs`)).href, required));
    }
    return modules.get(key);
  }
  async function select(keys) {
    return Object.fromEntries(await Promise.all(keys.map(async key => [key, await load(key)])));
  }
  const dependency = (specifier, required) => checkedImport(specifier, () =>
    isolated ? pathToFileURL(fallback.resolve(specifier)).href : dependencyUrl(specifier, fallback), required);
  return {
    companion: () => load('companion'),
    relay: () => select(['native', 'accounts']),
    receipts: () => load('creationReceipts'),
    desktop: () => select(['native', 'creationReceipts', 'accounts', 'codexSender', 'agConfig', 'processEvidence']),
    sidecar: () => load('sidecar'),
    async mcp() {
      const [{ McpServer }, { StdioServerTransport }, { z }] = await Promise.all([
        dependency('@modelcontextprotocol/sdk/server/mcp.js', ['McpServer', 'McpServer.prototype.registerTool', 'McpServer.prototype.connect']),
        dependency('@modelcontextprotocol/sdk/server/stdio.js', ['StdioServerTransport', 'StdioServerTransport.prototype.start',
          'StdioServerTransport.prototype.send', 'StdioServerTransport.prototype.close']),
        dependency('zod', ['z.string', 'z.number', 'z.union', 'z.enum', 'z.strictObject'])
      ]);
      return { McpServer, StdioServerTransport, z };
    }
  };
}
