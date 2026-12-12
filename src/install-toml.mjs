import { must } from './config.mjs';

const prefixOf = (prefix, key) => prefix.every((part, i) => part === key[i]);
const keyOf = parts => JSON.stringify(parts);
const encodeKey = part => /^[A-Za-z0-9_-]+$/.test(part) ? part : JSON.stringify(part);
const formatError = message => must(false, 'MCP_CONFIG_FORMAT', message);

function lex(text) {
  const tokens = [];
  const punctuation = '[]{}=,.';
  for (let i = 0; i < text.length;) {
    const start = i;
    const char = text[i++];
    let type = 'symbol';
    if (char === ' ' || char === '\t' || char === '\uFEFF' && start === 0) continue;
    if (char === '\r' || char === '\n') {
      if (char === '\r' && text[i] === '\n') ++i;
      type = 'newline';
    } else if (char === '#') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') ++i;
      type = 'comment';
    } else if (char === '"' || char === "'") {
      const multiline = text.startsWith(char.repeat(3), start);
      if (multiline) i += 2;
      let closed = false;
      while (i < text.length) {
        if (char === '"' && text[i] === '\\') { i += 2; continue; }
        if (!multiline && (text[i] === '\n' || text[i] === '\r')) break;
        if (text.startsWith(multiline ? char.repeat(3) : char, i)) {
          i += multiline ? 3 : 1;
          if (multiline) for (let extra = 0; extra < 2 && text[i] === char; ++extra) ++i;
          closed = true;
          break;
        }
        ++i;
      }
      if (!closed) formatError('The Codex TOML contains an unterminated string');
      type = 'string';
    } else if (!punctuation.includes(char)) {
      while (i < text.length && !(' \t\r\n#"\'[]{}=,.'.includes(text[i]))) ++i;
      type = 'bare';
    }
    tokens.push({ type, raw: text.slice(start, i), start, end: i });
  }
  return tokens;
}

function stringValue(token) {
  const raw = token.raw;
  const multiline = raw.startsWith(raw[0].repeat(3));
  const value = multiline ? raw.slice(3, -3).replace(/^\r?\n/, '').replaceAll('\r\n', '\n') : raw.slice(1, -1);
  if (raw[0] === "'") return value;
  const escapes = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };
  return value.replace(/\\(?:[ \t]*\n[ \t\n]*|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|x[0-9a-fA-F]{2}|.)/gu, match => {
    const escape = match.slice(1);
    if (multiline && escape.includes('\n')) return '';
    if (Object.hasOwn(escapes, escape)) return escapes[escape];
    if (escape.length > 1 && /^[uUx]/.test(escape)) {
      const scalar = Number.parseInt(escape.slice(1), 16);
      if (scalar <= 0x10ffff && !(scalar >= 0xd800 && scalar <= 0xdfff)) return String.fromCodePoint(scalar);
    }
    return formatError('The Codex TOML contains an invalid string escape');
  });
}

function readKey(tokens) {
  if (!tokens.length || tokens.length % 2 === 0) formatError('The Codex TOML contains an invalid key');
  return tokens.flatMap((token, index) => {
    if (index % 2) {
      if (token.raw !== '.') formatError('The Codex TOML contains an invalid dotted key');
      return [];
    }
    if (token.type === 'string') return [stringValue(token)];
    if (token.type === 'bare' && /^[A-Za-z0-9_-]+$/.test(token.raw)) return [token.raw];
    return formatError('The Codex TOML contains an invalid key');
  });
}

function* statements(tokens, endOfFile) {
  let statement = [];
  let brackets = 0;
  for (const token of tokens) {
    if (token.raw === '[' || token.raw === '{') ++brackets;
    if (token.raw === ']' || token.raw === '}') --brackets;
    if (brackets < 0) formatError('The Codex TOML contains an unmatched closing delimiter');
    if (token.type === 'newline' && brackets === 0 && statement.length) {
      yield { tokens: statement, end: token.end };
      statement = [];
    } else if (token.type !== 'comment' && token.type !== 'newline') statement.push(token);
  }
  if (brackets !== 0) formatError('The Codex TOML contains an unclosed array or table');
  if (statement.length) yield { tokens: statement, end: endOfFile };
}

function* inlineEntries(tokens) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < tokens.length; ++i) {
    const char = tokens[i].raw;
    if (char === '[' || char === '{') ++depth;
    if (char === ']' || char === '}') --depth;
    if (char === ',' && depth === 0) {
      if (i > start) yield tokens.slice(start, i);
      start = i + 1;
    }
  }
  if (start < tokens.length) yield tokens.slice(start);
}

function scan(text, target) {
  const fields = new Map();
  const root = { parts: [], tail: text.startsWith('\uFEFF') ? 1 : 0 };
  const tables = new Map([[keyOf([]), root]]);
  const inline = new Map();
  let current = root;
  let exists = false;
  const inScope = parts => prefixOf(parts, target) || prefixOf(target, parts);
  function assign(parent, tokens) {
    const equals = tokens.findIndex(token => token.raw === '=');
    if (equals < 1) formatError('The Codex TOML contains an invalid assignment');
    const parts = [...parent, ...readKey(tokens.slice(0, equals))];
    if (!inScope(parts)) return;
    exists ||= prefixOf(target, parts);
    const key = keyOf(parts);
    if (fields.has(key)) formatError('The project-desktop-bridge TOML contains duplicate managed keys');
    const value = tokens.slice(equals + 1);
    if (!value.length) formatError('The project-desktop-bridge TOML contains a missing value');
    fields.set(key, value);
    if (value[0].raw === '{' && value.at(-1).raw === '}') {
      const inner = value.slice(1, -1);
      inline.set(key, { parts, close: value.at(-1).start, hasValues: inner.length > 0, hasTrailingComma: inner.at(-1)?.raw === ',' });
      for (const entry of inlineEntries(inner)) assign(parts, entry);
    }
  }
  for (const row of statements(lex(text), text.length)) {
    const tokens = row.tokens;
    if (tokens[0].raw === '[') {
      const brackets = tokens[1]?.raw === '[' ? 2 : 1;
      if (tokens.at(-1)?.raw !== ']' || (brackets === 2 && tokens.at(-2)?.raw !== ']')) formatError('The Codex TOML contains an invalid table');
      const parts = readKey(tokens.slice(brackets, -brackets));
      current = { parts, tail: row.end };
      if (inScope(parts)) {
        if (brackets === 2 || tables.has(keyOf(parts))) formatError('The project-desktop-bridge TOML contains an ambiguous table');
        exists ||= prefixOf(target, parts);
        tables.set(keyOf(parts), current);
      }
    } else {
      if (inScope(current.parts)) assign(current.parts, tokens);
      current.tail = row.end;
    }
  }
  return { fields, tables, inline, exists };
}

function arrayStrings(tokens) {
  if (tokens[0].raw !== '[' || tokens.at(-1).raw !== ']') return null;
  const result = [];
  for (let i = 1; i < tokens.length - 1; i += 2) {
    const token = tokens[i];
    const comma = i + 1 < tokens.length - 1 ? tokens[i + 1] : undefined;
    if (token.type !== 'string' || comma && comma.raw !== ',') return null;
    result.push({ token, comma, value: stringValue(token) });
  }
  return result;
}

function editValue(edits, tokens, expected) {
  const edit = (token, text) => edits.push({ start: token.start, end: token.end, text });
  const insert = (start, text) => edits.push({ start, end: start, text });
  const array = Array.isArray(expected) ? arrayStrings(tokens) : null;
  if (array) {
    for (const [i, part] of array.entries()) {
      if (i < expected.length) {
        if (part.value !== expected[i]) edit(part.token, JSON.stringify(expected[i]));
      } else {
        edit(part.token, '');
        if (part.comma) edit(part.comma, '');
      }
    }
    if (expected.length > array.length) {
      const end = tokens.at(-1).start;
      const last = array.at(-1);
      if (last && !last.comma && last.token.end !== end) insert(last.token.end, ',');
      const prefix = last && !last.comma && last.token.end === end ? ', ' : last ? ' ' : '';
      insert(end, prefix + expected.slice(array.length).map(value => JSON.stringify(value)).join(', '));
    }
  } else {
    edit(tokens[0], JSON.stringify(expected));
    // The scanner leaves comments and newlines outside the editable tokens.
    for (const token of tokens.slice(1)) edit(token, '');
  }
}

export function planCodexToml(source, command, args, env, update, { relay = false } = {}) {
  const target = ['mcp_servers', relay ? 'codex-native-relay' : 'project-desktop-bridge'];
  const text = source ?? '';
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const { fields, tables, inline, exists } = scan(text, target);
  const field = name => fields.get(keyOf([...target, name]));
  must(!field('url'), 'MCP_CONFIG_CONFLICT', target[1] + ' is already configured as an HTTP server');
  const managed = [[['command'], command], [['args'], args],
    ...Object.entries(env).map(([key, value]) => [['env', key], value])];
  if (relay) {
    const previous = field('env_vars');
    const vars = previous ? arrayStrings(previous)?.map(item => item.value) : [];
    if (!vars) formatError('codex-native-relay.env_vars must be a string array');
    if (!vars.includes('CODEX_APP_TOOLS_PIPE_PATH')) vars.push('CODEX_APP_TOOLS_PIPE_PATH');
    managed.push([['env_vars'], vars]);
  }
  const changes = [];
  const edits = [];
  const additions = new Map();
  if (!exists && !inline.has(keyOf(['mcp_servers'])) && !fields.has(keyOf(['mcp_servers']))) {
    const lines = ['[' + target.join('.') + ']',
      ...managed.filter(([key]) => key.length === 1).map(([key, value]) => key[0] + ' = ' + JSON.stringify(value)),
      'startup_timeout_sec = 20', 'tool_timeout_sec = 35'];
    if (Object.keys(env).length) lines.push('', '[' + target.join('.') + '.env]',
      ...Object.entries(env).map(([key, value]) => encodeKey(key) + ' = ' + JSON.stringify(value)));
    const separator = !text || text === '\uFEFF' || text.endsWith(newline + newline) ? '' : text.endsWith(newline) ? newline : newline + newline;
    return { text: text + separator + lines.join(newline) + newline,
      fields: [...managed.map(([key]) => key.join('.')), 'startup_timeout_sec', 'tool_timeout_sec'] };
  }
  if (!exists) managed.push([['startup_timeout_sec'], 20], [['tool_timeout_sec'], 35]);
  for (const [key, expected] of managed) {
    const parts = [...target, ...key];
    const tokens = fields.get(keyOf(parts));
    const actual = tokens && (Array.isArray(expected) ? arrayStrings(tokens)?.map(item => item.value)
      : tokens.length === 1 && tokens[0].type === 'string' ? stringValue(tokens[0]) : undefined);
    if (actual !== undefined && JSON.stringify(actual) === JSON.stringify(expected)) continue;
    const name = key.join('.');
    must(!exists || update, 'MCP_CONFIG_CONFLICT', 'The Codex MCP field ' + name + ' differs from the bridge configuration');
    changes.push(name);
    if (tokens) {
      editValue(edits, tokens, expected);
      continue;
    }
    for (let length = parts.length - 1; length >= 0; --length) {
      const parent = keyOf(parts.slice(0, length));
      const container = inline.get(parent) ?? tables.get(parent);
      if (container) {
        const values = additions.get(container) ?? [];
        values.push(parts.slice(length).map(encodeKey).join('.') + ' = ' + JSON.stringify(expected));
        additions.set(container, values);
        break;
      }
      if (fields.has(parent)) formatError('The project-desktop-bridge TOML table is defined as a scalar');
    }
  }
  for (const [container, values] of additions) {
    if (container.close !== undefined) {
      const separator = container.hasValues && !container.hasTrailingComma ? ', ' : container.hasValues ? ' ' : '';
      edits.push({ start: container.close, end: container.close, text: separator + values.join(', ') });
    } else {
      const tail = container.tail;
      const separator = tail > (text.startsWith('\uFEFF') ? 1 : 0) && !/[\r\n]$/.test(text.slice(0, tail)) ? newline : '';
      edits.push({ start: tail, end: tail, text: separator + values.join(newline) + newline });
    }
  }
  const result = edits.sort((a, b) => b.start - a.start || b.end - a.end).reduce(
    (value, { start, end, text: replacement }) => value.slice(0, start) + replacement + value.slice(end), text);
  return { text: result, fields: changes };
}
