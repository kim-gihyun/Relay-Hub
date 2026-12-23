// Antigravity CLI ("agy"), Google's replacement for the Gemini CLI.
//
// Checked against agy 1.6.2:
//   * the prompt goes in on stdin as one NDJSON line, so its length and characters never meet
//     a Windows command line;
//   * a model is a family plus an effort ("gemini-4-neon" + "high" = gemini-4-neon-high);
//   * a run can end with status SUCCESS and no text at all, when a tool it needed was refused;
//   * --mode plan is ignored (files do get written) while --disable-slash-commands is set.

import { detectUsageLimit } from '../usage-limits.mjs';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

// Used until the installed CLI has been asked for its own list.
const BUILTIN_MODELS = `gemini-4-neon-low	Gemini Neon (Low)
gemini-4-neon-medium	Gemini Neon (Medium)
gemini-4-neon-high	Gemini Neon (High)
gemini-4-neon-xhigh	Gemini Neon (XHigh)
gemini-4-carbon-low	Gemini Carbon (Low)
gemini-4-carbon-medium	Gemini Carbon (Medium)
gemini-4-carbon-high	Gemini Carbon (High)
gemini-helium-low	Gemini Helium (Low)
gemini-helium-medium	Gemini Helium (Medium)
gemini-helium-high	Gemini Helium (High)
gemini-helium-xhigh	Gemini Helium (XHigh)
gemini-4-hydrogen-low	Gemini Hydrogen (Low)
gemini-4-hydrogen-medium	Gemini Hydrogen (Medium)
gemini-4-hydrogen-high	Gemini Hydrogen (High)
gemini-4-hydrogen-xhigh	Gemini Hydrogen (XHigh)
gemini-pro-orchestrator-neon	Orchestrator (Neon)
gemini-pro-orchestrator	Orchestrator (Carbon)`;

// Names Relay used for the same models with the Gemini CLI.
const RENAMED = {
  'gemini-4-helium': 'gemini-helium',
  'orchestrator-neon': 'gemini-pro-orchestrator-neon',
  'orchestrator-carbon': 'gemini-pro-orchestrator',
};

/** Reads `agy models` output into families: [{ id, label, efforts: ['low', …] }]. */
export function parseAgyModels(text) {
  const families = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9.-]*)\t+(.+?)\s*$/i.exec(line);
    if (!match) continue;
    const effort = EFFORT_SUFFIX.exec(match[1])?.[1] || null;
    const id = effort ? match[1].slice(0, -effort.length - 1) : match[1];
    const label = effort ? match[2].replace(/\s*\([^)]*\)$/, '') : match[2];
    if (!families.has(id)) families.set(id, { id, label, efforts: [] });
    if (effort) families.get(id).efforts.push(effort);
  }
  for (const family of families.values()) family.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  return [...families.values()];
}

export const BUILTIN_AGY_FAMILIES = parseAgyModels(BUILTIN_MODELS);

/**
 * Picks the exact model name for `--model`. The effort is moved to the nearest one the family
 * has (Relay's "max" is xhigh for most). Returns null for "let the CLI choose".
 */
export function resolveAgyModel(model, thinking, families = BUILTIN_AGY_FAMILIES) {
  let wanted = String(model || '').trim();
  if (!wanted || wanted === 'auto' || wanted === 'default') return null;
  wanted = RENAMED[wanted] || wanted;
  if (EFFORT_SUFFIX.test(wanted)) return wanted;
  const family = families.find((f) => f.id === wanted);
  if (!family) return wanted; // the CLI answers with a clear "not recognized" error
  if (!family.efforts.length) return family.id;
  const target = Math.max(0, EFFORTS.indexOf(thinking === 'minimal' ? 'low' : thinking));
  const nearest = [...family.efforts].sort(
    (a, b) => Math.abs(EFFORTS.indexOf(a) - target) - Math.abs(EFFORTS.indexOf(b) - target)
  )[0];
  return `${family.id}-${nearest}`;
}

export function buildAgyArgs({ model, thinking, permission = 'default', sandbox = false, families }) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  const slug = resolveAgyModel(model, thinking, families);
  if (slug) args.push('--model', slug);
  if (permission === 'plan') {
    args.push('--mode', 'plan'); // must not be combined with --disable-slash-commands, see above
  } else {
    args.push('--disable-slash-commands');
    if (permission === 'bypass') args.push('--dangerously-skip-permissions');
    else args.push('--mode', permission === 'auto' ? 'auto' : 'accept-edits');
  }
  if (sandbox) args.push('--sandbox');
  return args;
}

/**
 * One refused shell command ends a whole agy run without an answer. When commands are off, the
 * agent has to know before it starts, so that it works with its file tools instead.
 */
export function agyPermissionNote(permission) {
  if (permission === 'auto' || permission === 'bypass') return '';
  return '[Permissions for this run: shell commands are switched off and trying one ends the run. Use the file tools to list, read, search and edit files. If something really needs a command, say which one in your answer.]\n\n';
}

const TOOL_DETAIL_KEYS = ['Path', 'CommandLine', 'Query', 'Url', 'Pattern', 'path', 'command', 'query'];

function toolLabel(info = {}) {
  const params = info.parameters || {};
  const key = TOOL_DETAIL_KEYS.find((k) => typeof params[k] === 'string');
  const detail = key ? params[key].split(/[\\/]/).slice(/path/i.test(key) ? -2 : 0).join('/') : '';
  const name = String(info.name || 'tool').replace(/_/g, ' ');
  return detail ? `${name}: ${detail}` : name;
}

/** Follows one agy event stream. Feed it lines, then read `finish()`. */
export function createAgyReader({ onChunk, onActivity } = {}) {
  let text = '';
  let result = null;
  let plain = '';
  let lastStep = null;
  const denied = [];
  return {
    push(line) {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        plain += `${line}\n`;
        return;
      }
      if (ev.event === 'result') {
        result = ev.result || {};
        return;
      }
      const step = ev.event === 'step_update' ? ev.step_update : null;
      if (!step) return;
      if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
        // Text from separate steps ("I'll look at the file." … "Done.") must not run together.
        const gap = text.trim() && lastStep !== step.step_index && !/\n\s*$/.test(text) ? '\n\n' : '';
        if (step.text_delta.trim() || text) {
          lastStep = step.step_index;
          text += gap + step.text_delta;
          onActivity?.({ kind: 'phase', phase: 'writing', label: 'Writing response…', ephemeral: true });
          onChunk?.(gap + step.text_delta);
        }
      } else if (step.step_type === 'tool') {
        const info = step.tool_info || {};
        if (step.state === 'ACTIVE') {
          onActivity?.({ kind: 'tool', phase: 'research', toolName: info.name || step.tool_name || 'tool', label: toolLabel(info) });
        } else if (/permission|denied/i.test(info.error?.message || '')) {
          denied.push(toolLabel(info));
        }
      }
    },
    finish() {
      let finalText = text.trim();
      if (!finalText && String(result?.response || '').trim()) {
        finalText = result.response.trim();
        onChunk?.(finalText);
      }
      const error = String(result?.error || '').trim();
      return {
        text: finalText,
        error,
        denied,
        failed: Boolean(result && result.status && result.status !== 'SUCCESS'),
        usageLimit: error ? detectUsageLimit(error) : null,
        plain: plain.trim(),
      };
    },
  };
}

/** What to tell the user when a run ends without any text. */
export function agyEmptyReplyMessage({ denied = [], error = '', plain = '' }, stderr = '') {
  if (error) return error.split('\n')[0].slice(0, 500);
  if (denied.length || /auto-denied|requires? the .* permission/i.test(stderr)) {
    const what = denied.length ? ` (${denied.slice(0, 3).join('; ')})` : '';
    return `Antigravity stopped because it was not allowed to run something it needed${what}. Switch this agent to "Auto" in the permissions menu so it can run commands, then send it again.`;
  }
  return stderr.trim().slice(-500) || plain.slice(-500) || 'Antigravity finished without sending any text. Open Connect and press Check again.';
}
