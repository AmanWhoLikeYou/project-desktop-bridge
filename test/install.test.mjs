import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyInstall, planInstall } from '../src/install.mjs';
import { planCodexToml } from '../src/install-toml.mjs';
import { planRelay } from '../scripts/relay.mjs';

test('Windows setup merges both MCP servers and updates a custom Codex home exactly once', t => {
  const home = temp(t);
  const codexHome = path.join(home, 'custom Codex');
  const options = { home, codexHome, host: null, update: true, relayRoot: path.join(home, '上游 目录') };
  mkdirSync(codexHome);
  const file = path.join(codexHome, 'config.toml');
  const previous = [
    '[mcp_servers.other]', 'command = "keep"',
    '[mcp_servers."codex-native-relay"]', 'command = "old"', 'args = ["old.mjs"]',
    'env_vars = ["EXISTING"] # preserve', 'startup_timeout_sec = 90',
    '[mcp_servers.codex-native-relay.env]', 'CUSTOM = "keep"', ''
  ].join('\r\n');
  writeFileSync(file, previous);
  const { updates } = planInstall(null, options);
  assert.equal(updates.filter(update => update.file === file).length, 1);
  const backup = applyInstall(updates, path.join(home, 'backup'));
  const merged = read(file);
  assert.equal(read(path.join(backup, '0-config.toml')), previous);
  assert.match(merged, /env_vars = \["EXISTING", "CODEX_APP_TOOLS_PIPE_PATH"\] # preserve/);
  assert.match(merged, /startup_timeout_sec = 90/);
  assert.match(merged, /CUSTOM = "keep"/);
  assert.match(merged, /command = "keep"/);
  assert.match(merged, /native-relay\.mjs/);
  assert.ok(merged.includes(quote(options.relayRoot)));
  assert.match(merged, /\[mcp_servers\.project-desktop-bridge\]/);
  assert.equal(read(path.join(codexHome, 'skills', mcpName, 'SKILL.md')), readNormalized(codexSkillSource));
  assert.deepEqual(planInstall(null, options).updates, []);
});

test('a fresh Windows relay inherits only the pipe variable name and stays off WSL', t => {
  const home = temp(t);
  const options = { home, host: null, relayRoot: path.join(home, 'upstream') };
  const text = planInstall(null, options).updates[0].after;
  assert.match(text, /\[mcp_servers.codex-native-relay\]/);
  assert.match(text, /env_vars = \["CODEX_APP_TOOLS_PIPE_PATH"\]/);
  assert.doesNotMatch(text, /CODEX_APP_TOOLS_PIPE_PATH\s*=/);
  const host = 'remote-wsl:Ubuntu';
  assert.throws(() => planInstall(null, { ...options, host }), { code: 'INSTALL_ARGUMENT' });
  assert.doesNotMatch(planInstall(null, { home, host }).updates[0].after, /native-relay/);
});

test('relay bootstrap is staged, and a valid existing executor is reused', async t => {
  const home = temp(t);
  const file = path.join(home, 'native-relay.json');
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  const original = '{"custom":42,"desktopTasks":false}';
  writeFileSync(file, original);
  await assert.rejects(planRelay(file, async () => { throw new Error('unavailable'); }), /unavailable/);
  assert.equal(read(file), original);
  const changes = await planRelay(file, async () => id);
  assert.equal(read(file), original);
  applyInstall(changes, path.join(home, 'backup'));
  assert.equal(json(file).relayThreadId, id);
  assert.equal(json(file).desktopTasks, true);
  assert.equal(json(file).custom, 42);
  assert.deepEqual(await planRelay(file, assert.fail), []);
  writeJson(file, { relayThreadId: id });
  assert.deepEqual((await planRelay(file, assert.fail))[0].fields, ['desktopTasks']);
  writeJson(file, { relayThreadId: 'invalid' });
  await assert.rejects(planRelay(file, assert.fail), { code: 'RELAY_CONFIG' });
});

test('relay registration preserves inline tables and rejects incompatible server settings', () => {
  const plan = source => planCodexToml(source, 'node', ['entry'], {}, true, { relay: true });
  const source = 'mcp_servers = { codex-native-relay = { command = "old", env_vars = ["CUSTOM",] } }';
  const updated = plan(source).text;
  assert.match(updated, /"CUSTOM", "CODEX_APP_TOOLS_PIPE_PATH"/);
  assert.equal(plan(updated).text, updated);
  assert.throws(() => plan('[mcp_servers.codex-native-relay]\nenv_vars = "bad"'), { code: 'MCP_CONFIG_FORMAT' });
  assert.throws(() => plan('[mcp_servers.codex-native-relay]\nurl = "http://localhost"'), { code: 'MCP_CONFIG_CONFLICT' });
});

const link = { id: 'collaboration', antigravity: { projectId: 'project-id' } };
const entry = fileURLToPath(new URL('../src/main.mjs', import.meta.url));
const agSkillSource = fileURLToPath(new URL('../skills/antigravity/project-desktop-bridge/SKILL.md', import.meta.url));
const codexSkillSource = fileURLToPath(new URL('../skills/codex/project-desktop-bridge/SKILL.md', import.meta.url));
const mcpName = 'project-desktop-bridge';
const hookName = 'project-bridge-collaboration-stop';
const node = process.execPath;
const quote = JSON.stringify;
const read = file => readFileSync(file, 'utf8');
const readNormalized = file => read(file).replaceAll('\r\n', '\n');
const json = file => JSON.parse(read(file));
const writeJson = (file, value) => writeFileSync(file, JSON.stringify(value));

function temp(t) {
  const parent = realpathSync.native(tmpdir());
  const root = mkdtempSync(path.join(parent, 'project-bridge-install-'));
  t.after(() => {
    assert.equal(path.dirname(realpathSync.native(root)), parent);
    rmSync(root, { recursive: true });
  });
  return root;
}

function fixture(t) {
  const root = temp(t);
  const home = path.join(root, 'profile');
  const backups = path.join(root, 'backups');
  const options = { home, host: 'remote-wsl:Ubuntu' };
  applyInstall(planInstall(link, options).updates, backups);
  const ag = path.join(home, '.gemini', 'config');
  return { home, backups, options, codex: path.join(home, '.codex', 'config.toml'),
    mcp: path.join(ag, 'mcp_config.json'), hooks: path.join(ag, 'hooks.json'),
    agSkill: path.join(ag, 'skills', mcpName, 'SKILL.md'),
    codexSkill: path.join(home, '.codex', 'skills', mcpName, 'SKILL.md') };
}

test('one global installation needs no registered link and preserves generated and legacy assignments', t => {
  const { options, backups, home } = fixture(t);
  const settings = path.join(home, '.gemini/config/config.json');
  const original = json(settings);
  const plan = planInstall(null, { ...options, update: true });
  assert.equal(plan.hook.name, 'project-desktop-bridge-stop');
  assert.match(plan.hook.config.Stop[0].command, /@desktop-v2/);
  applyInstall(plan.updates, backups);
  const config = json(settings);
  assert.deepEqual(config.sidecars['project-bridge-collaboration'], original.sidecars['project-bridge-collaboration']);
  assert.equal(config.sidecars[mcpName].enabled, true);
  assert.equal(config.sidecars[mcpName].projectId, undefined);
  config.sidecars[mcpName].projectId = 'generated';
  writeJson(settings, config);
  assert.deepEqual(planInstall(null, options).updates, []);
});

test('matching TOML fields accept quoted sections, comments, multiline args and custom timeouts', t => {
  const { options, codex } = fixture(t);
  const source = [
    '\uFEFF# file comment', '[mcp_servers."project-desktop-bridge"] # adapter comment',
    "command = '" + node + "' # runtime comment", '',
    'args = [ # editable args with user comments', '  ' + quote(entry) + ', # entry path',
    "  'mcp',", "  'codex',", '] # args tail',
    'startup_timeout_sec = 51.5 # first start', 'tool_timeout_sec = 81 # user wait',
    "[mcp_servers.'project-desktop-bridge'.env]", "PROJECT_BRIDGE_WSL_DISTRO = 'Ubuntu' # selected distro",
    'ANOTHER_VAR = "retain"', '[other]', 'unrelated = """text', '[mcp_servers.project-desktop-bridge]', 'still inside the string"""', ''
  ].join('\r\n');
  writeFileSync(codex, source);
  assert.deepEqual(planInstall(link, options).updates, []);
  assert.equal(read(codex), source);
});

test('a dry plan without update rejects TOML, Antigravity MCP and hook field conflicts', t => {
  const { options, codex, mcp, hooks } = fixture(t);
  const saved = read(codex);
  writeFileSync(codex, saved.replace('command = ' + quote(node), 'command = "old-node"'));
  assert.throws(() => planInstall(link, options), { code: 'MCP_CONFIG_CONFLICT', message: /command/ });
  writeFileSync(codex, saved);
  const mcpConfig = json(mcp);
  mcpConfig.mcpServers[mcpName].args = ['wrong'];
  writeJson(mcp, mcpConfig);
  assert.throws(() => planInstall(link, options), { code: 'MCP_CONFIG_CONFLICT', message: /args/ });
  mcpConfig.mcpServers[mcpName].args = [entry, 'mcp', 'antigravity'];
  writeJson(mcp, mcpConfig);
  const hookConfig = json(hooks);
  hookConfig[hookName].Stop[0].command = 'old executable hook stop collaboration';
  writeJson(hooks, hookConfig);
  assert.throws(() => planInstall(link, options), { code: 'HOOK_CONFIG_CONFLICT' });
});

test('update applies only the managed fields and preserves all comments, timeouts, and extra MCP or hook values', t => {
  const { options, backups, codex, mcp, hooks } = fixture(t);
  const source = [
    '# my config', '[mcp_servers.project-desktop-bridge] # my comment', 'command = "old-node" # keep command note',
    'args = [', '  "old-main", # main note', '  "wrong-mode", # mode note', '  "codex",',
    '  "extra-managed-arg", # keep the removed argument comment', '] # args end',
    'startup_timeout_sec = 46 # startup note', 'tool_timeout_sec = 92.5 # tool note',
    '[mcp_servers.project-desktop-bridge.env]', 'PROJECT_BRIDGE_WSL_DISTRO = "Debian" # distro note',
    'CUSTOM = "untouched"', '', '[mcp_servers.another]', 'command = "some-other-app" # retain', ''
  ].join('\r\n');
  writeFileSync(codex, source);
  const mcpConfig = json(mcp);
  const customMcp = { command: 'unrelated-binary', args: ['run'], enabled: false };
  mcpConfig.mcpServers.another = customMcp;
  const managedMcp = mcpConfig.mcpServers[mcpName];
  Object.assign(managedMcp, { command: 'old-node', args: ['old-main'], timeout: 73, disabled: true,
    env: { PROJECT_BRIDGE_WSL_DISTRO: 'Debian', CUSTOM: 'untouched' } });
  writeJson(mcp, mcpConfig);
  const hookConfig = json(hooks);
  const oldHandler = hookConfig[hookName].Stop[0];
  const command = oldHandler.command;
  oldHandler.command = 'old executable "hook" "stop" "collaboration"';
  oldHandler.timeout = 17;
  hookConfig[hookName].enabled = false;
  const otherHandler = { type: 'command', command: 'echo custom', timeout: 24 };
  hookConfig[hookName].Stop.push(otherHandler);
  hookConfig.custom = { Stop: [otherHandler] };
  writeJson(hooks, hookConfig);
  const { updates } = planInstall(link, { ...options, update: true });
  assert.deepEqual(updates.map(({ file, fields }) => [file, fields]), [
    [codex, ['command', 'args', 'env.PROJECT_BRIDGE_WSL_DISTRO']],
    [mcp, ['command', 'args', 'env.PROJECT_BRIDGE_WSL_DISTRO']],
    [hooks, [hookName + '.Stop[0].command']]
  ]);
  assert.equal(read(codex), source);
  const backup = applyInstall(updates, backups);
  assert.equal(read(path.join(backup, '0-config.toml')), source);
  const edited = read(codex);
  for (const row of source.split('\r\n')) {
    if (!row.includes('#')) continue;
    assert.ok(edited.includes(row.slice(row.indexOf('#'))));
  }
  assert.ok(edited.includes('startup_timeout_sec = 46 # startup note\r\n'));
  assert.ok(edited.includes('tool_timeout_sec = 92.5 # tool note\r\n'));
  assert.ok(edited.endsWith('[mcp_servers.another]\r\ncommand = "some-other-app" # retain\r\n'));
  assert.doesNotMatch(edited, /extra-managed-arg|old-main|old-node/);
  assert.deepEqual(json(mcp).mcpServers.another, customMcp);
  assert.deepEqual(json(mcp).mcpServers[mcpName], { ...managedMcp, command: node, args: [entry, 'mcp', 'antigravity'],
    env: { PROJECT_BRIDGE_WSL_DISTRO: 'Ubuntu', CUSTOM: 'untouched' } });
  assert.deepEqual(json(hooks), { ...hookConfig, [hookName]: { enabled: false,
    Stop: [{ type: 'command', command, timeout: 17 }, otherHandler] } });
  assert.deepEqual(planInstall(link, options).updates, []);
});

test('dotted TOML keys and inline env updates keep additions inside the existing namespace', () => {
  const env = { PROJECT_BRIDGE_WSL_DISTRO: 'Ubuntu' };
  const args = [entry, 'mcp', 'codex'];
  const inline = '[mcp_servers]\nproject-desktop-bridge = { command = "wrong", args = ["one"], env = { CUSTOM = "keep" } } # tail\n';
  const updated = planCodexToml(inline, node, args, env, true);
  assert.ok(updated.text.includes('CUSTOM = "keep"'));
  assert.ok(updated.text.endsWith('# tail\n'));
  assert.deepEqual(planCodexToml(updated.text, node, args, env, false).fields, []);
  const dotted = 'mcp_servers.project-desktop-bridge.command = ' + quote(node) + '\n' +
    'mcp_servers.project-desktop-bridge.args = ' + quote(args) + '\n\n[unrelated]\nfoo = 1\n';
  const added = planCodexToml(dotted, node, args, env, true);
  assert.match(added.text, /env\.PROJECT_BRIDGE_WSL_DISTRO = "Ubuntu"\n\n\[unrelated\]/);
  assert.deepEqual(planCodexToml(added.text, node, args, env, false).fields, []);
});

test('a failed later write rolls back an earlier replacement and keeps the existing staging file and backups', t => {
  const root = temp(t);
  const home = path.join(root, 'profile');
  const backups = path.join(root, 'backups');
  const options = { home, host: null, update: true };
  const first = path.join(home, '.codex', 'config.toml');
  mkdirSync(path.dirname(first), { recursive: true });
  const original = '[mcp_servers.project-desktop-bridge]\ncommand = "old"\nargs = []\n# restore me\n';
  writeFileSync(first, original);
  const plan = planInstall(link, options);
  const second = plan.updates[1].file;
  mkdirSync(path.dirname(second), { recursive: true });
  const collision = second + '.project-bridge-' + process.pid + '.tmp';
  writeFileSync(collision, 'leave this staging file alone');
  assert.throws(() => applyInstall(plan.updates, backups), { code: 'EEXIST' });
  assert.equal(read(first), original);
  assert.equal(read(collision), 'leave this staging file alone');
  assert.deepEqual(readdirSync(path.dirname(second)), [path.basename(collision)]);
  const [backup] = readdirSync(backups);
  assert.equal(read(path.join(backups, backup, '0-config.toml')), original);
});

test('install syncs dedicated Antigravity and Codex skills and guards customized skills behind --update', t => {
  const { options, backups, agSkill, codexSkill } = fixture(t);
  assert.equal(read(agSkill), readNormalized(agSkillSource));
  assert.equal(read(codexSkill), readNormalized(codexSkillSource));
  for (const skill of [agSkill, codexSkill]) {
    const body = read(skill);
    assert.match(body, /默认省略 `linkId`/);
    assert.match(body, /未明确要求续派时.*新建/);
    assert.match(body, /`PROJECT_MATCH_NOT_FOUND`/);
    assert.match(body, /`PROJECT_MATCH_AMBIGUOUS`.*`root`/);
  }
  const agBody = read(agSkill);
  assert.match(agBody, /`6\.2 sol`、`6\.2sol` 和 `GPT-6\.2-Sol` 对应精确模型 ID `gpt-6\.2-sol`/);
  assert.match(agBody, /其他用户显式指定的模型名原样传给 Codex 校验/);
  assert.match(agBody, /默认使用 `xhigh`/);
  assert.match(agBody, /低=`low`、中=`medium`、高=`high`、极高=`xhigh`、`ultra`=`ultra`/);
  assert.match(agBody, /必须调用 `ask_question` 并等待/);
  assert.match(agBody, /PROJECT_MATCH_NOT_FOUND.*重试.*禁止.*`worker-relay`/);
  assert.match(agBody, /gpt-6\.3-astra/);
  for (const skill of [agSkill, codexSkill]) assert.match(read(skill), /install\.cmd.*install\.cmd --wsl Ubuntu/);
  assert.match(read(codexSkill), /gemini-4-hydrogen.*observedModel/);
  assert.deepEqual(planInstall(link, options).updates, []);

  writeFileSync(agSkill, '# custom antigravity skill\n');
  assert.throws(() => planInstall(link, options), { code: 'SKILL_CONFIG_CONFLICT', message: /Antigravity/ });
  writeFileSync(codexSkill, '# custom codex skill\n');
  const { updates } = planInstall(link, { ...options, update: true });
  assert.deepEqual(updates.map(({ file, fields }) => [file, fields]), [
    [agSkill, ['content']],
    [codexSkill, ['content']]
  ]);
  const backup = applyInstall(updates, backups);
  assert.equal(read(path.join(backup, '0-SKILL.md')), '# custom antigravity skill\n');
  assert.equal(read(path.join(backup, '1-SKILL.md')), '# custom codex skill\n');
  assert.equal(read(agSkill), readNormalized(agSkillSource));
  assert.equal(read(codexSkill), readNormalized(codexSkillSource));
  assert.deepEqual(planInstall(link, options).updates, []);
});
