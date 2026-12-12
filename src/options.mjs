import { codexEfforts, defaultCodexEffort, defaultCodexModel, must } from './config.mjs';

// Agent API takes one native model ID, including its thinking level where supported.
const variants = new Map([
  ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']]
]);

export function targetOptions(provider, input) {
  const model = input.model?.trim();
  const effort = input.effort;
  must(model === undefined || model.length > 0, 'INVALID_MODEL', 'A model name cannot be empty');
  if (provider === 'codex') {
    const thinking = effort ?? defaultCodexEffort;
    must(codexEfforts.includes(thinking), 'INVALID_EFFORT', 'Choose a supported Codex reasoning effort');
    return { model: model ?? defaultCodexModel, effort: thinking };
  }
  must(model === undefined || (/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(model) && !/^gpt-/i.test(model)),
    'INVALID_MODEL', 'Specify an Antigravity tier (flash_lite, flash, pro) or a native Antigravity model ID');
  if (effort === undefined) return { model };
  const suffix = model?.match(/-(low|medium|high|xhigh)$/);
  const base = suffix ? model.slice(0, -suffix[0].length) : model;
  must(variants.get(base)?.includes(effort) && (!suffix || suffix[1] === effort),
    'UNSUPPORTED_OPTION', 'Antigravity needs a matching model variant. Use gemini-4-neon or gemini-4-hydrogen with low/medium/high/xhigh, or specify a native ID without effort');
  return { model: `${base}-${effort}`, effort };
}

export function conversationRequest(link, target, prompt, model) {
  return { projectId: link.antigravity.projectId, title: target.title, ...(model ? { model } : {}), prompt: [{ text: prompt }] };
}

export function followUpArgs(id, prompt, model) {
  // Preserve agent-to-agent attribution unless an explicit model requires a native user turn.
  return ['send-message', ...(model ? ['--as-user', '--model=' + model] : []), id, prompt];
}
