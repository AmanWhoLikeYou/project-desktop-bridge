import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { error, must, UUID } from './config.mjs';

const defaultReadBytes = 16 * 1024 * 1024;
const reverseBlockBytes = 64 * 1024;
const anchorBytes = 64;
export const taskMarker = id => `[Project Bridge task ${id}]`;
export const returnMarker = id => `[Project Bridge result ${id}]`;
export const isReturn = text => /^\[Project Bridge result [0-9a-f-]{36}\]$/i.test(firstLine(antigravityUserText(text)));
const isInput = record => record.role === 'user' || record.role === 'handoff';
const firstLine = text => text.split(/\r?\n/, 1)[0];
const antigravityUserText = text => text.replace(/^<USER_REQUEST>\s*/i, '');

export function parseAntigravityLog(source) {
  return source.split('\n').slice(0, -1).map(parseAntigravityRecord).filter(Boolean);
}

function parseAntigravityRecord(line) {
  if (!line.trim()) return null;
  let item;
  try { item = JSON.parse(line); }
  catch { throw error('HISTORY_FORMAT', 'The Antigravity transcript format is unsupported'); }
  if (!Number.isSafeInteger(item?.step_index)) return null;
  if (item.type === 'USER_INPUT' && item.source === 'USER_EXPLICIT' && typeof item.content === 'string') {
    return { index: item.step_index, role: 'user', text: item.content };
  }
  if (item.type === 'SYSTEM_MESSAGE' && item.source === 'SYSTEM' && typeof item.content === 'string') {
    const match = /\n<SYSTEM_MESSAGE>\r?\n\[Message\][^\r\n]* sender=system priority=[A-Z_]+ content=(\[Project Bridge (?:task|result) [0-9a-f-]{36}\][\s\S]*?)\r?\n<\/SYSTEM_MESSAGE>\s*$/i.exec(item.content);
    if (match) return { index: item.step_index, role: 'handoff', text: match[1] };
  }
  if (item.type === 'PLANNER_RESPONSE' && item.source === 'MODEL' && item.status === 'DONE' && typeof item.content === 'string') {
    return { index: item.step_index, role: 'assistant', text: item.content, finalCandidate: !item.tool_calls?.length,
      ...(typeof item.model === 'string' ? { model: item.model.slice(0, 128) } : {}) };
  }
  return null;
}

function readTranscript(id, home, read) {
  must(UUID.test(id), 'INVALID_CHAT', 'An Antigravity chat ID is required');
  const brain = path.join(home, '.gemini', 'antigravity', 'brain');
  const requested = path.join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
  let physical, fd;
  try {
    physical = realpathSync.native(requested);
    must(path.relative(realpathSync.native(brain), physical) === path.join(id, '.system_generated', 'logs', 'transcript.jsonl'), 'HISTORY_PATH', 'The transcript was redirected');
    fd = openSync(physical, 'r');
    const stat = fstatSync(fd, { bigint: true });
    const identity = `${stat.dev}:${stat.ino}`;
    const size = Number(stat.size);
    must(stat.isFile() && stat.nlink === 1n && Number.isSafeInteger(size), 'HISTORY_PATH', 'The transcript is not a supported regular file');
    const result = read(fd, size, identity);
    const current = statSync(requested, { bigint: true });
    must(realpathSync.native(requested) === physical && `${current.dev}:${current.ino}` === identity &&
      current.nlink === 1n && current.size >= stat.size, 'HISTORY_CHANGED', 'The transcript changed during the read');
    return result;
  } catch (cause) {
    if (cause.code === 'ENOENT') throw error('HISTORY_UNAVAILABLE', 'This older or newly created Antigravity chat has no local transcript yet. History is available after Antigravity generates one.');
    throw cause;
  } finally { if (fd !== undefined) closeSync(fd); }
}

function readAt(fd, start, length) {
  const data = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, data, offset, length - offset, start + offset);
    must(count > 0, 'HISTORY_CHANGED', 'The transcript changed during the read');
    offset += count;
  }
  return data;
}

function positionAnchor(fd, offset) {
  const start = Math.max(0, offset - anchorBytes);
  return createHash('sha256').update(readAt(fd, start, offset - start)).digest('base64url');
}

export function antigravityBaseline(id, home = homedir()) {
  try {
    return readTranscript(id, home, (fd, offset, identity) => ({
      offset, identity, anchor: positionAnchor(fd, offset),
      skipPartial: offset > 0 && readAt(fd, offset - 1, 1)[0] !== 10
    }));
  } catch (cause) {
    if (cause.code !== 'HISTORY_UNAVAILABLE') throw cause;
    return { offset: 0, identity: null };
  }
}

function* reverseRecords(fd, end, maxRecordBytes) {
  let fragments = [];
  let length = 0;
  let discardTail = true;
  const prepend = fragment => {
    length += fragment.length;
    if (length <= maxRecordBytes && fragment.length) fragments.push(fragment);
  };
  function record(prefix, offset) {
    if (prefix.length + length > maxRecordBytes) return { offset, oversized: true };
    const line = fragments.length ? Buffer.concat([prefix, ...fragments.reverse()], prefix.length + length) : prefix;
    return { offset, row: parseAntigravityRecord(line.toString('utf8')) };
  }
  for (let endOffset = end; endOffset > 0;) {
    const offset = Math.max(0, endOffset - reverseBlockBytes);
    const block = readAt(fd, offset, endOffset - offset);
    let boundary = block.length;
    while (boundary > 0) {
      const newline = block.lastIndexOf(10, boundary - 1);
      if (newline < 0) break;
      if (!discardTail) yield record(block.subarray(newline + 1, boundary), offset + newline + 1);
      discardTail = false;
      fragments = [];
      length = 0;
      boundary = newline;
    }
    if (!discardTail) prepend(block.subarray(0, boundary));
    endOffset = offset;
  }
  if (!discardTail) yield record(Buffer.alloc(0), 0);
}

export function antigravityLastInput(id, home = homedir(), maxRecordBytes = defaultReadBytes) {
  return readTranscript(id, home, (fd, size) => {
    for (const { row, oversized } of reverseRecords(fd, size, maxRecordBytes)) {
      must(!oversized, 'HISTORY_RECORD_LIMIT', 'The latest Antigravity input could not be verified');
      if (row && isInput(row)) return row.text;
    }
  });
}

export function antigravityPage(id, home = homedir(), { limit = 10, cursor, maxRecordBytes = defaultReadBytes } = {}) {
  return readTranscript(id, home, (fd, size, identity) => {
    let end = size;
    let before = Infinity;
    if (cursor !== undefined) {
      const position = /^v1:(\d+:\d+):(\d+):([\w-]{43})$/.exec(cursor);
      if (position) {
        end = Number(position[2]);
        must(position[1] === identity && Number.isSafeInteger(end) && end <= size &&
          position[3] === positionAnchor(fd, end), 'INVALID_CURSOR', 'The Antigravity history cursor is stale');
      } else {
        before = Number(cursor);
        must(Number.isSafeInteger(before) && before >= 0, 'INVALID_CURSOR', 'Invalid Antigravity history cursor');
      }
    }
    const messages = [];
    let oldestOffset;
    for (const { row, offset } of reverseRecords(fd, end, maxRecordBytes)) {
      if (!row || row.index >= before) continue;
      if (messages.length === limit) {
        return { messages: messages.reverse(), nextCursor: `v1:${identity}:${oldestOffset}:${positionAnchor(fd, oldestOffset)}` };
      }
      oldestOffset = offset;
      messages.push({ role: row.role, text: row.text.slice(0, 12000) });
    }
    return { messages: messages.reverse(), nextCursor: null };
  });
}

export function observeAntigravityLog(id, home, marker, idle, previous, maxBytes = defaultReadBytes) {
  return readTranscript(id, home, (fd, size, identity) => {
    const valid = previous && Number.isSafeInteger(previous.offset) && previous.offset >= 0 && previous.offset <= size &&
      (previous.identity === identity || previous.identity === null && previous.offset === 0) &&
      (!previous.anchor || previous.anchor === positionAnchor(fd, previous.offset));
    let offset = valid ? previous.offset : previous ? 0 : Math.max(0, size - maxBytes);
    let skipPartial = valid ? Boolean(previous.skipPartial) : offset > 0 && readAt(fd, offset - 1, 1)[0] !== 10;
    let execution = valid ? previous.execution : undefined;
    const data = readAt(fd, offset, Math.min(maxBytes, size - offset));
    const firstNewline = skipPartial ? data.indexOf(10) : -1;
    const completeEnd = data.lastIndexOf(10) + 1;
    if (completeEnd) {
      const firstComplete = firstNewline + 1;
      for (let start = firstComplete; start < completeEnd;) {
        const newline = data.indexOf(10, start);
        const row = parseAntigravityRecord(data.toString('utf8', start, newline));
        if (row) execution = advanceExecution(execution, row, marker);
        start = newline + 1;
      }
      offset += completeEnd;
      skipPartial = false;
    } else if (data.length === maxBytes) {
      // An oversized line might hide the next input boundary.
      if (!skipPartial && execution && !execution.closed) execution = { ...execution, closed: true, response: undefined };
      offset += data.length;
      skipPartial = true;
    }
    const transcript = valid && previous.identity === identity && offset === previous.offset &&
      skipPartial === Boolean(previous.skipPartial) && execution === previous.execution
      ? previous : { offset, identity, anchor: positionAnchor(fd, offset), skipPartial, execution };
    const caughtUp = offset === size && !skipPartial;
    return { transcript, caughtUp, result: executionResult(execution, idle && caughtUp, !idle && caughtUp) };
  });
}

export function codexUserText(turn) {
  return codexUserInputs(turn).flat();
}

function codexUserInputs(turn) {
  return (turn?.items ?? []).flatMap(item => {
    if (item.type === 'userMessage') {
      const blocks = (item.content ?? []).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text);
      return blocks.length ? [blocks] : [];
    }
    if (item.type !== 'functionCallOutput' || item.namespace !== 'codex_app' || !['send_message_to_thread', 'create_thread'].includes(item.name)) return [];
    const envelope = item.output?.text;
    if (typeof envelope !== 'string' || item.output.truncated) return [];
    const match = /^<codex_delegation>\s*<source_thread_id>[^<]+<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>\s*$/.exec(envelope);
    return match ? [[match[1]]] : [];
  });
}

export function codexResult(turns, marker, nativeTurnId) {
  let turn;
  if (nativeTurnId) {
    turn = turns.find(candidate => candidate.id === nativeTurnId);
  } else {
    const matched = turns.map(candidate => ({ candidate, inputs: codexUserInputs(candidate) }))
      .filter(({ inputs }) => inputs.some(([text]) => firstLine(text) === marker));
    if (matched.length > 1 || matched.some(({ inputs }) => inputs.length > 1)) {
      return { state: 'delivery_unknown', reason: 'The native turn contains ambiguous user input' };
    }
    turn = matched[0]?.candidate;
  }
  if (!turn) return null;
  const id = turn.id;
  const result = (turn.items ?? []).filter(item => item.type === 'agentMessage' && item.phase === 'final_answer' && typeof item.text === 'string').at(-1)?.text;
  if (turn.status === 'completed') return { state: 'completed', nativeTurnId: id, result: result ?? '',
    ...(typeof turn.model === 'string' ? { observedModel: turn.model.slice(0, 128) } : {}) };
  if (['failed', 'interrupted'].includes(turn.status)) return { state: turn.status, nativeTurnId: id, result: result ?? '' };
  return { state: 'running', nativeTurnId: id };
}

function advanceExecution(execution, row, marker) {
  if (isInput(row) && firstLine(antigravityUserText(row.text)) === marker) {
    return execution ? { ...execution, ambiguous: true } : { inputIndex: row.index };
  }
  if (!execution || execution.closed) return execution;
  if (isInput(row)) return { ...execution, closed: true };
  if (row.index > execution.inputIndex) {
    return { ...execution, response: row.role === 'assistant' && row.finalCandidate ? row.text : undefined, model: row.model };
  }
  return execution;
}

function executionResult(execution, idle, active) {
  if (!execution) return null;
  if (execution.ambiguous) return { state: 'delivery_unknown', reason: 'The transcript repeats the task marker' };
  const nativeTurnId = String(execution.inputIndex);
  if (idle && execution.response !== undefined) return { state: 'completed', nativeTurnId, result: execution.response,
    ...(execution.model ? { observedModel: execution.model } : {}) };
  return { state: 'running', nativeTurnId, active: active && !execution.closed };
}

export function antigravityResult(records, marker, idle) {
  const execution = records.reduce((state, row) => advanceExecution(state, row, marker), undefined);
  return executionResult(execution, idle, !idle);
}
