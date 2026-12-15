import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { desktopSidecar, desktopWorker, digest, must, stateDir, wslHost } from './config.mjs';
import { planCodexToml } from './install-toml.mjs';
import { installedLink } from './store.mjs';

const name = 'project-desktop-bridge';
const entrypoint = fileURLToPath(new URL('./main.mjs', import.meta.url));
const antigravitySkillSource = fileURLToPath(new URL('../skills/antigravity/project-desktop-bridge/SKILL.md', import.meta.url));
const codexSkillSource = fileURLToPath(new URL('../skills/codex/project-desktop-bridge/SKILL.md', import.meta.url));
const read = file => existsSync(file) ? readFileSync(file, 'utf8') : null;
const readNormalized = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const parse = value => value?.replace(/^\uFEFF/, '').trim() ? JSON.parse(value.replace(/^\uFEFF/, '')) : {};
const json = value => JSON.stringify(value, null, 2) + '\n';
const object = value => value && typeof value === 'object' && !Array.isArray(value);

function hookCommand(args) {
  if (process.platform !== 'win32') return args.map(value => "'" + value.replaceAll("'", "'\"'\"'") + "'").join(' ');
  must(args.every(value => !/["%\r\n!]/.test(value)), 'HOOK_COMMAND_PATH', 'The hook command path contains unsupported cmd.exe characters');
  return '@' + args.map(value => '"' + value + '"').join(' ');
}

function setManagedFields(entry, expected, fields, update, code, description, prefix = '') {
  for (const [key, value] of Object.entries(expected)) {
    if (equal(entry[key], value)) continue;
    must(update, code, description + ' field ' + prefix + key + ' differs from the bridge configuration');
    entry[key] = value;
    fields.push(prefix + key);
  }
}

function planMcp(config, expected, update) {
  must(object(config) && (config.mcpServers === undefined || object(config.mcpServers)),
    'MCP_CONFIG_CONFLICT', 'The Antigravity MCP config must contain an mcpServers object');
  config.mcpServers ??= {};
  const entry = config.mcpServers[name];
  if (!Object.hasOwn(config.mcpServers, name)) {
    config.mcpServers[name] = expected;
    return ['command', 'args', ...Object.keys(expected.env ?? {}).map(key => 'env.' + key)];
  }
  must(object(entry), 'MCP_CONFIG_CONFLICT', 'The Antigravity bridge MCP entry must be an object');
  const fields = [];
  setManagedFields(entry, { command: expected.command, args: expected.args }, fields, update, 'MCP_CONFIG_CONFLICT', 'The Antigravity MCP');
  if (expected.env) {
    must(entry.env === undefined || object(entry.env), 'MCP_CONFIG_CONFLICT', 'The Antigravity bridge env must be an object');
    entry.env ??= {};
    setManagedFields(entry.env, expected.env, fields, update, 'MCP_CONFIG_CONFLICT', 'The Antigravity MCP', 'env.');
  }
  return fields;
}

function planHook(config, hookName, command, linkId, update) {
  must(object(config), 'HOOK_CONFIG_CONFLICT', 'Antigravity hooks.json must contain named hook groups');
  const handler = { type: 'command', command, timeout: 2 };
  if (!Object.hasOwn(config, hookName)) {
    config[hookName] = { Stop: [handler] };
    return [hookName + '.Stop[0].command'];
  }
  const group = config[hookName];
  must(object(group) && (group.enabled === undefined || typeof group.enabled === 'boolean') &&
    (group.Stop === undefined || Array.isArray(group.Stop)), 'HOOK_CONFIG_CONFLICT', 'The Antigravity bridge Stop hook has an invalid group');
  const handlers = group.Stop ?? [];
  const suffix = new RegExp("(?:^|\\s)[\"']?hook[\"']?\\s+[\"']?stop[\"']?\\s+[\"']?" + linkId + "[\"']?\\s*$");
  const candidates = handlers.flatMap((item, index) => object(item) && (item.type === undefined || item.type === 'command') &&
    typeof item.command === 'string' && (item.command === command || suffix.test(item.command)) ? [index] : []);
  must(candidates.length <= 1, 'HOOK_CONFIG_CONFLICT', 'Several Stop handlers claim the same project bridge');
  if (candidates.length === 1 && handlers[candidates[0]].command === command) return [];
  must(update, 'HOOK_CONFIG_CONFLICT', 'The Antigravity Stop hook name already points to another configuration');
  const index = candidates[0] ?? 0;
  if (handlers.length === 0) group.Stop = [handler];
  else {
    must((candidates.length === 1 || handlers.length === 1) && object(handlers[index]) &&
      (handlers[index].type === undefined || handlers[index].type === 'command'), 'HOOK_CONFIG_CONFLICT',
    'The bridge command cannot be identified among the Antigravity Stop handlers');
    handlers[index].command = command;
  }
  return [hookName + '.Stop[' + index + '].command'];
}

function planSkill(saved, expected, label, update) {
  if (saved === expected) return [];
  if (saved !== null) must(update, 'SKILL_CONFIG_CONFLICT', 'The ' + label + ' skill differs from the bridge skill');
  return ['content'];
}

export function planInstall(link, { home = homedir(), codexHome = path.join(home, '.codex'), runtime = process.execPath,
  host = wslHost, update = false, repairAssignment = false, relayRoot } = {}) {
  const global = link === null;
  const id = global ? desktopWorker : link.id;
  must(global || /^[a-z][a-z0-9-]{0,39}$/.test(id ?? ''), 'INVALID_LINK', 'Choose a registered project link');
  const agConfig = path.join(home, '.gemini', 'config');
  const codexFile = path.join(codexHome, 'config.toml');
  const settings = path.join(agConfig, 'config.json');
  const mcp = path.join(agConfig, 'mcp_config.json');
  const hooksFile = path.join(agConfig, 'hooks.json');
  const sidecarId = global ? desktopSidecar : 'project-bridge-' + id;
  const sidecar = path.join(agConfig, 'sidecars', sidecarId, 'sidecar.json');
  const linuxEnv = host ? { PROJECT_BRIDGE_WSL_DISTRO: host.slice('remote-wsl:'.length) } : {};
  // The desktop hosts cache MCP processes. A code change must invalidate their
  // launch configuration as well as the Sidecar's display revision.
  const revision = digest(['config', 'creation-failure', 'desktop', 'main', 'model-cache', 'options', 'store', 'transcript', 'upstream', 'worker', 'wsl', 'wsl-native']
    .map(file => readNormalized(new URL('./' + file + '.mjs', import.meta.url)))
    .concat(readNormalized(new URL('../package-lock.json', import.meta.url)))).slice(0, 10);
  const mcpEnv = global ? { ...linuxEnv, PROJECT_BRIDGE_REVISION: revision } : linuxEnv;
  const updates = [];
  const add = (file, before, after, fields) => {
    if (before !== after) updates.push({ file, before, after, fields });
  };
  const addJson = (file, before, config, fields) => {
    if (before === null || !equal(parse(before), config)) add(file, before, json(config), fields);
  };

  const savedCodex = read(codexFile);
  const codex = planCodexToml(savedCodex, runtime, [entrypoint, 'mcp', 'codex'], mcpEnv, update);
  if (relayRoot) {
    must(global && !host, 'INSTALL_ARGUMENT', 'The native relay belongs to Windows Codex Desktop');
    const launcher = fileURLToPath(new URL('../scripts/native-relay.mjs', import.meta.url));
    const relay = planCodexToml(codex.text, runtime, [launcher, relayRoot], {}, update, { relay: true });
    codex.text = relay.text;
    codex.fields.push(...relay.fields.map(key => 'codex-native-relay.' + key));
  }
  add(codexFile, savedCodex, codex.text, codex.fields);

  const savedMcp = read(mcp);
  const mcpConfig = parse(savedMcp);
  const mcpFields = planMcp(mcpConfig, { command: runtime, args: [entrypoint, 'mcp', 'antigravity'], ...(host || global ? { env: mcpEnv } : {}) }, update);
  addJson(mcp, savedMcp, mcpConfig, mcpFields);

  const savedHooks = read(hooksFile);
  const hooksConfig = parse(savedHooks);
  const hookName = sidecarId + '-stop';
  const hookFields = planHook(hooksConfig, hookName, hookCommand([runtime, entrypoint, 'hook', 'stop', id]), id, update);
  addJson(hooksFile, savedHooks, hooksConfig, hookFields);

  const savedSidecar = read(sidecar);
  const sidecarEntry = parse(savedSidecar);
  const label = 'Project Desktop Bridge (' + (global ? 'global' : id) + ')';
  must(object(sidecarEntry) && (savedSidecar === null || typeof sidecarEntry.display_name === 'string' && sidecarEntry.display_name.startsWith(label)),
    'SIDECAR_CONFIG_CONFLICT', 'This sidecar name is already in use');
  const sidecarFields = [];
  setManagedFields(sidecarEntry, { command: runtime, args: [entrypoint, 'sidecar', id] }, sidecarFields, update || savedSidecar === null,
    'SIDECAR_CONFIG_CONFLICT', 'The Antigravity sidecar');
  if (savedSidecar === null) {
    sidecarEntry.restart_policy = 'on-failure';
    sidecarFields.push('restart_policy');
  }
  setManagedFields(sidecarEntry, { display_name: label + ' [' + revision + ']' }, sidecarFields, true,
    'SIDECAR_CONFIG_CONFLICT', 'The Antigravity sidecar');
  addJson(sidecar, savedSidecar, sidecarEntry, sidecarFields);

  const savedSettings = read(settings);
  const agSettings = parse(savedSettings);
  must(object(agSettings) && (agSettings.sidecars === undefined || object(agSettings.sidecars)),
    'SIDECAR_CONFIG_CONFLICT', 'The Antigravity sidecar settings must contain an object');
  agSettings.sidecars ??= {};
  const current = agSettings.sidecars[sidecarId];
  must(current === undefined || object(current), 'SIDECAR_CONFIG_CONFLICT', 'The Antigravity bridge sidecar settings must be an object');
  if (!global && current?.projectId && current.projectId !== link.antigravity.projectId) {
    const generated = parse(read(path.join(agConfig, 'projects', current.projectId + '.json')));
    must(repairAssignment && savedSidecar !== null && generated.id === current.projectId && generated.name === sidecarId,
      'SIDECAR_PROJECT_CONFLICT', 'This sidecar ID is assigned to another project');
  }
  agSettings.sidecars[sidecarId] = { schemaVersion: 1, ...current, enabled: true,
    ...(global ? {} : { projectId: link.antigravity.projectId }) };
  const settingsFields = Object.entries(agSettings.sidecars[sidecarId]).filter(([key, value]) => !equal(current?.[key], value))
    .map(([key]) => 'sidecars.' + sidecarId + '.' + key);
  addJson(settings, savedSettings, agSettings, settingsFields);

  const agSkill = path.join(agConfig, 'skills', name, 'SKILL.md');
  const savedAgSkill = read(agSkill);
  const expectedAgSkill = readNormalized(antigravitySkillSource);
  const agSkillFields = planSkill(savedAgSkill, expectedAgSkill, 'Antigravity', update);
  add(agSkill, savedAgSkill, expectedAgSkill, agSkillFields);

  const codexSkill = path.join(codexHome, 'skills', name, 'SKILL.md');
  const savedCodexSkill = read(codexSkill);
  const expectedCodexSkill = readNormalized(codexSkillSource);
  const codexSkillFields = planSkill(savedCodexSkill, expectedCodexSkill, 'Codex', update);
  add(codexSkill, savedCodexSkill, expectedCodexSkill, codexSkillFields);

  return { updates, hook: { file: hooksFile, name: hookName, config: hooksConfig[hookName] } };
}

function replace(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  const staging = file + '.project-bridge-' + process.pid + '.tmp';
  const descriptor = openSync(staging, 'wx', 0o600);
  try {
    try { writeFileSync(descriptor, content); }
    finally { closeSync(descriptor); }
    renameSync(staging, file);
  } finally {
    if (existsSync(staging)) unlinkSync(staging);
  }
}

export function applyInstall(updates, backupRoot = stateDir) {
  if (!updates.length) return undefined;
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const backup = mkdtempSync(path.join(backupRoot, 'backup-' + Date.now() + '-'));
  for (const [index, { file, before }] of updates.entries()) {
    must(read(file) === before, 'CONFIG_CHANGED', 'A client configuration changed during installation');
    if (before !== null) writeFileSync(path.join(backup, index + '-' + path.basename(file)), before, { flag: 'wx', mode: 0o600 });
  }
  const applied = [];
  try {
    for (const change of updates) {
      must(read(change.file) === change.before, 'CONFIG_CHANGED', 'A client configuration changed during installation');
      replace(change.file, change.after);
      applied.push(change);
    }
  } catch (cause) {
    const failures = [];
    for (const { file, before, after } of applied.reverse()) {
      try {
        if (read(file) !== after) continue;
        if (before === null) unlinkSync(file);
        else replace(file, before);
      } catch (rollbackError) {
        failures.push(rollbackError);
      }
    }
    if (failures.length) throw Object.assign(new AggregateError([cause, ...failures], 'Installation rollback was incomplete. Backups are in ' + backup),
      { code: 'INSTALL_ROLLBACK' });
    throw cause;
  }
  return backup;
}

if (import.meta.main) {
  try {
    const [id, ...flags] = process.argv.slice(2);
    must(flags.every(flag => ['--apply', '--update', '--repair-assignment'].includes(flag)), 'INSTALL_ARGUMENT',
      'Use node src/install.mjs --global|<link-id> [--apply] [--update] [--repair-assignment]');
    const link = id === '--global' ? null : installedLink(id ?? '');
    must(id === '--global' || link, 'LINK_NOT_FOUND', 'Use --global for live discovery, or specify a registered link');
    const apply = flags.includes('--apply');
    const { updates, hook } = planInstall(link, { update: flags.includes('--update'), repairAssignment: flags.includes('--repair-assignment') });
    const backup = apply ? applyInstall(updates) : undefined;
    const changes = updates.map(({ file, fields }) => ({ file, fields }));
    console.log(JSON.stringify({ applied: apply, files: changes.map(change => change.file), changes, hook, backup }, null, 2));
  } catch (cause) {
    console.error(JSON.stringify({ code: cause.code ?? 'INSTALL_ERROR', message: cause.message }));
    process.exitCode = 1;
  }
}
