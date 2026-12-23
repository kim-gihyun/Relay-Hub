import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR, ROOT_DIR, ensureDataDir, getAgyFamilies, loadConfig } from '../config.mjs';
import { logEvent } from '../logger.mjs';
import { spawnAgentCli } from '../cli-resolve.mjs';
import { withCliUse } from '../cli-gate.mjs';
import { getUploadsDir } from '../uploads.mjs';
import { detectUsageLimit } from '../usage-limits.mjs';
import { isMac } from '../platform.mjs';
import { killProcessTree } from '../process-tree.mjs';
import { agyEmptyReplyMessage, agyPermissionNote, buildAgyArgs, createAgyReader, resolveAgyModel } from './antigravity.mjs';

function ensureRelayMcpConfigFile() {
  ensureDataDir();
  const cfgPath = path.join(DATA_DIR, 'mcp-config.json');
  const mcpEntry = path.join(ROOT_DIR, 'src', 'mcp-server.mjs');
  const payload = {
    mcpServers: {
      'relay-hub': {
        command: process.execPath,
        args: [mcpEntry],
        env: { RELAY_DATA_DIR: DATA_DIR },
      },
    },
  };
  const next = JSON.stringify(payload, null, 2);
  let current = null;
  try {
    current = fs.readFileSync(cfgPath, 'utf8');
  } catch {
    current = null;
  }
  // Parallel runs (compare / consensus) read this file while others start: only rewrite when
  // it actually changed, and swap it in atomically so nobody sees a half-written file.
  if (current !== next) {
    const tmp = `${cfgPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, next, 'utf8');
    fs.renameSync(tmp, cfgPath);
  }
  return cfgPath;
}

/**
 * Environment for a spawned agent CLI. Variables that tie a process to a *parent* Claude Code
 * session are dropped so a nested CLI always starts as its own independent session.
 */
export function buildAgentEnv(extraEnv = {}, stripEnvKeys = []) {
  const env = { ...process.env, ...extraEnv };
  for (const key of Object.keys(env)) {
    if (
      key === 'CLAUDECODE' ||
      key === 'CLAUDE_PID' ||
      /^CLAUDE_CODE_(?:SESSION|CHILD|MESSAGING|ENTRYPOINT|STARTER)/.test(key)
    ) {
      delete env[key];
    }
  }
  for (const k of stripEnvKeys) delete env[k];
  if (isMac) {
    // Claude Code finds its sign-in in the Keychain by this name.
    const { username } = os.userInfo();
    env.USER ||= username;
    env.LOGNAME ||= username;
  }
  return env;
}

function cleanCliStderr(stderr) {
  return String(stderr || '')
    .split(/\r?\n/)
    .filter(
      (l) =>
        !/Warning:\s*(?:Basic terminal detected|256-color support)/i.test(l) &&
        !/Ripgrep is not available/i.test(l) &&
        !/Loaded cached credentials/i.test(l)
    )
    .join('\n')
    .trim();
}

function formatToolDetail(toolName, input) {
  const name = String(toolName || 'tool');
  if (!input || typeof input !== 'object') return name;
  const pick = (v, max = 64) =>
    v ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '';

  if (input.file_path || input.path || input.Path) {
    const full = String(input.file_path || input.path || input.Path);
    const base = full.split(/[\\/]/).slice(-2).join('/');
    return `${name} ${base}`;
  }
  if (input.command || input.CommandLine) {
    return `${name}: ${pick(input.command || input.CommandLine, 56)}`;
  }
  if (input.pattern || input.query || input.Query) {
    return `${name}: ${pick(input.pattern || input.query || input.Query, 52)}`;
  }
  if (input.description || input.prompt || input.Role) {
    return `${name}: ${pick(input.description || input.Role || input.prompt, 56)}`;
  }
  if (input.url) {
    return `${name}: ${pick(input.url, 56)}`;
  }
  return name;
}

const GATE_ID = { agy: 'gemini' };
const closing = new Set(); // CLIs that have answered and are shutting down

/** Resolves once every CLI that already answered has really exited, or after `maxWaitMs`. */
export async function waitForClosingClis(maxWaitMs = 4000) {
  if (!closing.size) return;
  let timer;
  await Promise.race([Promise.all(closing), new Promise((done) => (timer = setTimeout(done, maxWaitMs)))]);
  clearTimeout(timer);
}

function spawnJsonlCli(
  command,
  args,
  { cwd, stdinText, onLine, onPlainChunk, signal, stripEnvKeys = [], extraEnv = {}, isFinalLine = null }
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));
    const childEnv = buildAgentEnv(extraEnv, stripEnvKeys);
    // Never fall back to the folder Relay itself runs in: the agent would edit Relay.
    const folder = cwd || loadConfig().defaultWorkspace;
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
      return reject(new Error(`The project folder was not found: ${folder}. Choose another one under Files, or connect the drive it is on.`));
    }
    const child = spawnAgentCli(command, args, {
      cwd: folder,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let rawStdout = '';
    let lineBuffer = '';
    let stderr = '';
    let settled = false;
    // Decoding must continue across chunks: a chunk can end in the middle of a Korean or
    // accented letter, which would otherwise turn into replacement characters.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (onLine) {
        try {
          onLine(trimmed);
        } catch (err) {
          // One odd line (a tool printing "null") must not take Relay and every other chat down.
          logEvent('warn', `cli:${command}`, 'Skipped an output line Relay could not read', err.message);
        }
      } else {
        onPlainChunk?.(`${line}\n`);
      }
      if (!settled && isFinalLine?.(trimmed)) finishEarly();
    };

    // The answer is complete once the CLI says so. Its own shutdown takes another second or two
    // that nobody should wait for; it still counts as "in use" so an update cannot replace it.
    const finishEarly = () => {
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      const closed = new Promise((done) => child.once('close', done));
      const reaper = setTimeout(() => killProcessTree(child), 20000);
      reaper.unref?.();
      closing.add(closed);
      closed.then(() => {
        clearTimeout(reaper);
        closing.delete(closed);
      });
      withCliUse(GATE_ID[command] || command, () => closed, { brief: true }).catch(() => {});
      resolve({ rawStdout: rawStdout.trim(), stderr: cleanCliStderr(stderr) || stderr.trim(), exitCode: 0 });
    };

    child.stdout.on('data', (str) => {
      rawStdout += str;
      if (!onLine) {
        onPlainChunk?.(str);
        return;
      }
      lineBuffer += str;
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() || '';
      for (const line of lines) processLine(line);
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      logEvent('error', `cli:${command}`, 'Spawn error', err.message);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      signal?.removeEventListener('abort', onAbort);
      if (aborted) return reject(new Error('Aborted'));
      if (lineBuffer.trim()) processLine(lineBuffer);
      const cleanedStderr = cleanCliStderr(stderr) || stderr.trim();
      if (code !== 0 && !rawStdout.trim()) {
        const errMsg = `${command} exited with code ${code}: ${cleanedStderr.slice(-520)}`;
        logEvent('error', `cli:${command}`, errMsg);
        return reject(new Error(errMsg));
      }
      resolve({ rawStdout: rawStdout.trim(), stderr: cleanedStderr, exitCode: code });
    });

    // The CLI may exit before reading stdin (bad flag, not signed in); that must surface as
    // its real exit error, not as an unhandled EPIPE.
    child.stdin.on('error', () => {});
    if (stdinText) child.stdin.write(stdinText);
    child.stdin.end();
  });
}

function buildPowerDirective(options = {}) {
  const directives = [];
  if (options.ultraCode) {
    directives.push(
      '[ULTRACODE / ULTRATHINK MODE: Perform deep autonomous analysis, verify every edge case, edit cleanly end-to-end, and validate results thoroughly before responding.]'
    );
  }
  if (options.subagents) {
    directives.push(
      '[MULTI-AGENT MODE: Decompose complex work and use subagents/parallel analysis where helpful.]'
    );
  }
  if (options.reviewMode) {
    directives.push(
      '[CODE REVIEW MODE: Focus on bugs, regressions, security issues, architecture flaws, and concrete fixes.]'
    );
  }
  return directives.length ? `${directives.join('\n')}\n\n` : '';
}

function buildAttachmentNote(attachments = []) {
  if (!Array.isArray(attachments) || !attachments.length) return '';
  const lines = attachments.map((a) => `- ${a.name} (${a.mimeType}): ${a.filePath}`);
  return `Attached local files (inspect them directly as needed):\n${lines.join('\n')}\n\n`;
}

// Claude Code's own one-line sign-in notices ("Not logged in · Please run /login", "Invalid API
// key · Please run /login"). When one of these is the whole output, nobody answered.
const CLAUDE_SIGN_IN_NOTICE = /^[^\n]{0,160}Please run \/login[^\n]{0,40}$/i;

export async function runClaudeCli({
  cliCommand = 'claude',
  model,
  thinking = 'high',
  options = {},
  attachments = [],
  prompt,
  workspacePath,
  onChunk,
  onActivity,
  signal,
  waitForExit = false,
}) {
  const mcpConfig = ensureRelayMcpConfigFile();

  if (options.reviewMode) {
    onActivity?.({ kind: 'phase', phase: 'research', label: 'Running Claude UltraReview…' });
    const { rawStdout } = await spawnJsonlCli(cliCommand, ['ultrareview'], {
      cwd: workspacePath,
      stdinText: '',
      stripEnvKeys: ['ANTHROPIC_API_KEY'],
      onPlainChunk: onChunk,
      signal,
    });
    return { text: rawStdout, mode: 'cli', model: `${model || 'claude'} · ultrareview` };
  }

  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--mcp-config',
    mcpConfig,
  ];
  // Claude waits for every connector and plugin tool server to connect before it reads the
  // prompt: 6 to 20 s here, minutes when several start together, plus ~35k tokens of tool
  // descriptions. So only Relay's own tools are loaded unless the user asks for the rest.
  // Attached files are kept in Relay's own folder, outside the project.
  if (attachments?.length) args.push('--add-dir', getUploadsDir());
  if (!options.connectors) args.push('--strict-mcp-config');
  if (model && model !== 'auto' && model !== 'default') {
    args.push('--model', model);
  }

  const effectiveThinking = options.ultraCode ? 'max' : thinking;
  const claudeEffortMap = {
    minimal: 'low',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  };
  if (claudeEffortMap[effectiveThinking]) {
    args.push('--effort', claudeEffortMap[effectiveThinking]);
  }

  const perm = options.permissionMode || 'default';
  if (perm === 'bypass') {
    args.push('--dangerously-skip-permissions');
  } else {
    // There is nobody at a prompt to approve an edit here: without acceptEdits Claude refuses
    // every file change, while Codex and Antigravity can already edit inside the chat's folder.
    args.push('--permission-mode', { auto: 'auto', plan: 'plan' }[perm] || 'acceptEdits');
    // Relay's own tools are how an agent looks up what the others did.
    args.push('--allowedTools', 'mcp__relay-hub');
  }

  if (options.worktree) args.push('--worktree');
  if (options.chrome) args.push('--chrome');

  let streamedText = '';
  let assistantFallback = '';
  let resultFallback = '';
  let plainFallback = '';
  let detectedLimit = null;
  let resultIsError = false;
  let resultErrorText = '';
  let syntheticText = '';
  let syntheticError = '';
  let thinkingBuf = '';
  let lastThinkEmit = 0;
  let needParagraphSep = false;

  const finalPrompt = buildPowerDirective(options) + buildAttachmentNote(attachments) + prompt;
  onActivity?.({
    kind: 'phase',
    phase: 'reasoning',
    label: options.connectors ? 'Starting Claude Code and its connectors…' : 'Starting Claude Code…',
  });

  const { stderr, exitCode } = await spawnJsonlCli(cliCommand, args, {
    cwd: workspacePath,
    stdinText: finalPrompt,
    signal,
    stripEnvKeys: ['ANTHROPIC_API_KEY'],
    isFinalLine: (line) => !waitForExit && line.startsWith('{"type":"result"'),
    onLine: (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        plainFallback += `${line}\n`;
        const lim = detectUsageLimit(line, { strict: true });
        if (lim) detectedLimit = lim;
        return;
      }

      if (ev.type === 'rate_limit_event') {
        const status = String(ev.rate_limit_info?.status || ev.status || '').toLowerCase();
        // Claude Code emits informational rate_limit_event with status="allowed" on normal turns — ignore those!
        if (status === 'rejected' || status === 'rate_limited' || status === 'blocked' || ev.is_error) {
          const resetsAtRaw = ev.rate_limit_info?.resetsAt || ev.resetsAt;
          let resetAt = null;
          let resetText = 'Limit reached';
          if (typeof resetsAtRaw === 'number' && resetsAtRaw > 0) {
            const ms = resetsAtRaw < 1e12 ? resetsAtRaw * 1000 : resetsAtRaw;
            resetAt = new Date(ms).toISOString();
            resetText = `Resets at ${new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
          }
          detectedLimit = {
            limited: true,
            reason: ev.error?.message || ev.message || `Claude rate limit (${status || 'rejected'})`,
            resetText,
            resetAt,
            detectedAt: new Date().toISOString(),
          };
          onActivity?.({ kind: 'limit', phase: 'limit', label: `Usage limit · ${resetText}`, detail: detectedLimit.reason });
        }
      } else if (ev.type === 'error') {
        const msg = ev.error?.message || ev.message || JSON.stringify(ev);
        resultIsError = true;
        resultErrorText = msg;
        const lim = detectUsageLimit(msg);
        if (lim) {
          detectedLimit = lim;
          onActivity?.({ kind: 'limit', phase: 'limit', label: `Usage limit · ${lim.resetText}`, detail: lim.reason });
        }
      }

      // Claude keeps its thinking private but says how much there is: enough to show it is working.
      if (ev.type === 'system' && ev.subtype === 'thinking_tokens' && ev.estimated_tokens > 0) {
        const now = Date.now();
        if (now - lastThinkEmit > 850) {
          lastThinkEmit = now;
          onActivity?.({
            kind: 'thinking',
            phase: 'reasoning',
            label: `Reasoning… about ${Number(ev.estimated_tokens).toLocaleString('en-US')} tokens so far`,
            ephemeral: true,
          });
        }
      }

      if (ev.type === 'stream_event' && ev.event) {
        const inner = ev.event;
        if (inner.type === 'message_start') {
          if (streamedText.trim()) needParagraphSep = true;
          thinkingBuf = '';
        } else if (inner.type === 'content_block_start') {
          if (inner.content_block?.type === 'tool_use') {
            const tName = inner.content_block.name || 'tool';
            const isSub = /^(?:Agent|Task|Subagent|invoke_subagent)$/i.test(tName);
            onActivity?.({
              kind: isSub ? 'subagent' : 'tool',
              phase: 'research',
              toolName: tName,
              subagentDelta: isSub ? 1 : 0,
              label: isSub ? 'Delegating to subagent…' : `Preparing ${tName}…`,
              ephemeral: true,
            });
          } else if (inner.content_block?.type === 'thinking') {
            onActivity?.({ kind: 'phase', phase: 'reasoning', label: 'Reasoning…', ephemeral: true });
          } else if (inner.content_block?.type === 'text') {
            onActivity?.({ kind: 'phase', phase: 'writing', label: 'Writing response…', ephemeral: true });
          }
        } else if (inner.type === 'content_block_delta') {
          if (inner.delta?.type === 'thinking_delta' && inner.delta.thinking) {
            thinkingBuf += inner.delta.thinking;
            const now = Date.now();
            if (now - lastThinkEmit > 850) {
              lastThinkEmit = now;
              const snippet = thinkingBuf.replace(/\s+/g, ' ').trim().slice(-140);
              if (snippet.length > 12) {
                onActivity?.({ kind: 'thinking', phase: 'reasoning', label: snippet, ephemeral: true });
              }
            }
          } else if (inner.delta?.type === 'text_delta' && inner.delta.text) {
            const prefix = needParagraphSep ? '\n\n' : '';
            needParagraphSep = false;
            streamedText += prefix + inner.delta.text;
            onChunk?.(prefix + inner.delta.text);
          }
        }
      } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        // Claude Code reports its own failures ("Not logged in · Please run /login", "Invalid
        // API key", an API error) as a made-up assistant message: model "<synthetic>", usually
        // with an error code. That is not the model's answer and is never counted as one.
        const synthetic = Boolean(ev.error) || ev.message?.model === '<synthetic>';
        if (synthetic && ev.error) syntheticError = String(ev.error);
        for (const blk of ev.message.content) {
          if (synthetic) {
            if (blk.type === 'text' && blk.text) syntheticText = syntheticText ? `${syntheticText}\n${blk.text}` : blk.text;
            continue;
          }
          if (blk.type === 'tool_use') {
            const tName = blk.name || 'tool';
            const isSub = /^(?:Agent|Task|Subagent|invoke_subagent)$/i.test(tName);
            const label = formatToolDetail(tName, blk.input);
            onActivity?.({
              kind: isSub ? 'subagent' : 'tool',
              phase: 'research',
              toolName: tName,
              subagentDelta: isSub ? 1 : 0,
              label,
            });
          } else if (blk.type === 'text' && blk.text) {
            assistantFallback = assistantFallback ? `${assistantFallback}\n\n${blk.text}` : blk.text;
          }
        }
      } else if (ev.type === 'result') {
        const isErrResult = Boolean(ev.is_error || (ev.subtype && /^error/i.test(ev.subtype)));
        if (typeof ev.result === 'string') {
          resultFallback = ev.result;
          const lim = detectUsageLimit(ev.result, { strict: !isErrResult });
          if (lim) detectedLimit = lim;
        }
        if (isErrResult) {
          resultIsError = true;
          resultErrorText =
            (typeof ev.result === 'string' && ev.result) ||
            (Array.isArray(ev.errors) && ev.errors.join('; ')) ||
            ev.subtype ||
            'Claude CLI returned an error';
          const lim = detectUsageLimit(resultErrorText);
          if (lim) detectedLimit = lim;
        }
      }
    },
  });

  if (!detectedLimit && stderr) {
    detectedLimit = detectUsageLimit(stderr);
  }

  // An error with no real assistant output ("Not logged in · Please run /login", "Invalid API
  // key", "model not available", ...) is a failure, never a reply to show as the answer.
  const nothingFromTheModel = !streamedText && !assistantFallback;
  if (nothingFromTheModel && !detectedLimit && (resultIsError || syntheticError)) {
    throw new Error(resultErrorText || syntheticText || stderr || 'Claude Code returned an error.');
  }
  // Older CLI versions print the same sign-in notice without flagging it as an error.
  if (nothingFromTheModel && !detectedLimit && CLAUDE_SIGN_IN_NOTICE.test((resultFallback || syntheticText).trim())) {
    throw new Error((resultFallback || syntheticText).trim());
  }

  let finalText = streamedText;
  if (!finalText && resultFallback) {
    finalText = resultFallback;
    onChunk?.(finalText);
  } else if (!finalText && assistantFallback) {
    finalText = assistantFallback;
    onChunk?.(finalText);
  } else if (!finalText && plainFallback.trim()) {
    finalText = plainFallback.trim();
    onChunk?.(finalText);
  }

  if (!detectedLimit && finalText) {
    const strictLim = detectUsageLimit(finalText, { strict: true });
    if (strictLim) detectedLimit = strictLim;
  }

  // If Claude stopped early due to error/limit with partial or zero text, surface the real error cleanly!
  if (exitCode !== 0 && !detectedLimit && !finalText) {
    throw new Error(`claude exited with code ${exitCode}: ${stderr || resultErrorText}`);
  }
  if (resultIsError && !detectedLimit && !finalText) {
    throw new Error(resultErrorText);
  }
  if (!finalText && !detectedLimit) {
    throw new Error(
      stderr ||
        resultErrorText ||
        'Claude CLI returned no response. Verify Claude Code sign-in in Connect or click Update CLIs.'
    );
  }

  const tags = [effectiveThinking];
  if (perm !== 'default') tags.push(perm);
  if (options.ultraCode) tags.push('ultracode');
  return {
    text: finalText || (detectedLimit ? `Stopped due to Claude usage limit (${detectedLimit.resetText}).` : ''),
    mode: 'cli',
    model: `${model || 'claude-cli'} · ${tags.join(' · ')}`,
    usageLimit: detectedLimit,
  };
}

export async function runCodexCli({
  cliCommand = 'codex',
  model,
  thinking = 'high',
  options = {},
  attachments = [],
  prompt,
  workspacePath,
  onChunk,
  onActivity,
  signal,
  waitForExit = false,
  _retriedDefaultModel = false,
}) {
  const args = ['exec', '--skip-git-repo-check', '--json'];
  const effectiveModel = _retriedDefaultModel ? null : model;
  if (effectiveModel && effectiveModel !== 'auto' && effectiveModel !== 'default') {
    args.push('--model', effectiveModel);
  }

  const effectiveThinking = options.ultraCode ? 'max' : thinking;
  const codexEffortMap = {
    minimal: 'low',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  };
  if (codexEffortMap[effectiveThinking]) {
    // Unquoted on purpose: Codex treats a value that is not valid TOML as a plain string,
    // and an argument without quotes is safe on every launch path.
    args.push('-c', `model_reasoning_effort=${codexEffortMap[effectiveThinking]}`);
  }

  for (const att of attachments || []) {
    if (att.isImage && att.filePath && fs.existsSync(att.filePath)) {
      args.push('--image', att.filePath);
    }
  }

  const perm = options.permissionMode || 'default';
  if (perm === 'bypass') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (perm === 'auto') {
    args.push('--approve-for-me'); // brings its own workspace-write sandbox; Codex refuses both together
  } else if (perm === 'plan') {
    args.push('--sandbox', 'read-only');
  } else {
    args.push('--sandbox', 'workspace-write');
  }

  if (options.subagents || options.ultraCode) args.push('--subagents');
  if (options.worktree) args.push('--worktree');

  let finalText = '';
  let plainFallback = '';
  let detectedLimit = null;
  let lastErrorMsg = '';

  if (options.reviewMode) {
    args.push('review');
    onActivity?.({ kind: 'phase', phase: 'research', label: 'Running Codex review…' });
  } else {
    args.push('-');
    onActivity?.({
      kind: 'phase',
      phase: 'reasoning',
      label: _retriedDefaultModel ? 'Retrying with Codex default model…' : 'Starting Codex…',
    });
  }

  const finalPrompt = options.reviewMode
    ? ''
    : buildPowerDirective(options) + buildAttachmentNote(attachments) + prompt;

  const codexStrip = fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'))
    ? ['OPENAI_API_KEY']
    : [];

  let spawnRes;
  try {
    spawnRes = await spawnJsonlCli(cliCommand, args, {
      cwd: workspacePath,
      stdinText: finalPrompt,
      signal,
      stripEnvKeys: codexStrip,
      isFinalLine: (line) => !waitForExit && line.startsWith('{"type":"turn.completed"'),
      onLine: (line) => {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          if (!/^WARNING:/i.test(line)) plainFallback += `${line}\n`;
          const lim = detectUsageLimit(line, { strict: true });
          if (lim) detectedLimit = lim;
          return;
        }

        if (ev.type === 'error' || ev.type === 'turn.failed' || ev.type === 'response.failed') {
          const msg = ev.error?.message || ev.message || JSON.stringify(ev);
          lastErrorMsg = msg;
          const lim = detectUsageLimit(msg);
          if (lim) {
            detectedLimit = lim;
            onActivity?.({ kind: 'limit', phase: 'limit', label: `Usage limit · ${lim.resetText}` });
          }
        }

        const item = ev.item || {};
        if (ev.type === 'item.started') {
          if (item.type === 'command_execution') {
            const cmd = String(item.command || '').replace(/\s+/g, ' ').trim().slice(0, 56);
            onActivity?.({ kind: 'tool', phase: 'research', toolName: 'Shell', label: cmd ? `Shell: ${cmd}` : 'Running command…' });
          } else if (item.type === 'file_change') {
            const f = item.path || item.file_path || '';
            onActivity?.({ kind: 'tool', phase: 'research', toolName: 'Edit', label: f ? `Edit ${f}` : 'Editing files…' });
          } else if (item.type === 'reasoning') {
            const preview = String(item.text || item.summary || '').replace(/\s+/g, ' ').trim().slice(0, 120);
            onActivity?.({ kind: 'thinking', phase: 'reasoning', label: preview || 'Reasoning…', ephemeral: true });
          } else if (item.type === 'mcp_tool_call') {
            onActivity?.({ kind: 'tool', phase: 'research', toolName: 'MCP', label: `MCP: ${item.tool || 'tool'}` });
          } else if (item.type === 'web_search') {
            onActivity?.({ kind: 'tool', phase: 'research', toolName: 'Search', label: `Search: ${String(item.query || '').slice(0, 50)}` });
          }
        } else if (ev.type === 'item.completed') {
          if (item.type === 'reasoning' && (item.text || item.summary)) {
            const preview = String(item.text || item.summary).replace(/\s+/g, ' ').trim().slice(0, 130);
            onActivity?.({ kind: 'thinking', phase: 'reasoning', label: preview, ephemeral: true });
          } else if (item.type === 'agent_message' || item.type === 'message') {
            const txt =
              typeof item.text === 'string'
                ? item.text
                : Array.isArray(item.content)
                  ? item.content.map((c) => c.text || '').join('\n')
                  : '';
            if (txt) {
              onActivity?.({ kind: 'phase', phase: 'writing', label: 'Writing response…', ephemeral: true });
              const sep = finalText ? '\n\n' : '';
              finalText += sep + txt;
              onChunk?.(sep + txt);
            }
          }
        } else if ((ev.type === 'agent_message_delta' || ev.type === 'response.output_text.delta') && ev.delta) {
          finalText += ev.delta;
          onChunk?.(ev.delta);
        } else if (ev.type === 'response.output_text.done' && ev.text && !finalText) {
          finalText += ev.text;
          onChunk?.(ev.text);
        }
      },
    });
  } catch (err) {
    const errText = String(err?.message || '');
    if (
      !_retriedDefaultModel &&
      effectiveModel &&
      effectiveModel !== 'auto' &&
      effectiveModel !== 'default' &&
      /model.*(?:not found|does not exist|not supported|unavailable|invalid|access|permission)|unknown model|unsupported model/i.test(
        errText
      )
    ) {
      return runCodexCli({
        cliCommand,
        model: 'default',
        thinking,
        options,
        attachments,
        prompt,
        workspacePath,
        onChunk,
        onActivity,
        signal,
        _retriedDefaultModel: true,
      });
    }
    throw err;
  }

  const { stderr, exitCode } = spawnRes;
  if (!detectedLimit && stderr) detectedLimit = detectUsageLimit(stderr);

  if (!finalText && plainFallback.trim()) {
    finalText = plainFallback.trim();
    onChunk?.(finalText);
  }

  // Auto-fallback to Codex account default model if selected model isn't enabled on this user's plan
  const combinedErr = `${lastErrorMsg} ${stderr}`.trim();
  if (
    !finalText &&
    !detectedLimit &&
    !_retriedDefaultModel &&
    effectiveModel &&
    effectiveModel !== 'auto' &&
    effectiveModel !== 'default' &&
    /model.*(?:not found|does not exist|not supported|unavailable|invalid|access|permission)|unknown model|unsupported model/i.test(
      combinedErr
    )
  ) {
    return runCodexCli({
      cliCommand,
      model: 'default',
      thinking,
      options,
      attachments,
      prompt,
      workspacePath,
      onChunk,
      onActivity,
      signal,
      _retriedDefaultModel: true,
    });
  }

  if (!finalText && !detectedLimit) {
    throw new Error(
      lastErrorMsg ||
        stderr ||
        (exitCode !== 0
          ? `Codex CLI exited with code ${exitCode}. Check Connect → Codex sign-in or switch model.`
          : 'Codex CLI returned no text output. Try switching model or clicking Connect → Update CLIs.')
    );
  }

  const tags = [effectiveThinking];
  if (perm !== 'default') tags.push(perm);
  if (options.ultraCode) tags.push('ultracode');
  return {
    text: finalText || (detectedLimit ? `Stopped due to Codex usage limit (${detectedLimit.resetText}).` : ''),
    mode: 'cli',
    model: `${_retriedDefaultModel ? 'codex-default' : model || 'codex-cli'} · ${options.reviewMode ? 'review' : tags.join(' · ')}`,
    usageLimit: detectedLimit,
  };
}

// Google ended the Gemini CLI's "Sign in with Google" for personal accounts (the CLI answers
// "This client is no longer supported for Gemini Code Assist for individuals"). A Gemini API key
// still works, and so do Workspace / Cloud accounts that set GOOGLE_CLOUD_PROJECT.
const GEMINI_PERSONAL_SIGN_IN_ENDED =
  'Google no longer supports the Gemini CLI sign-in for personal Google accounts. Open Connect → Antigravity (Gemini) → "Use a free API key" and paste a Gemini API key. (Google Workspace or Cloud accounts: set GOOGLE_CLOUD_PROJECT.)';
const GEMINI_CHECK_CONNECT = 'Open Connect to check the Antigravity (Gemini) connection.';

/** The friendly explanation, with the CLI's own words kept for the "Technical details" view. */
function geminiPersonalSignInEnded(cliText) {
  const err = new Error(GEMINI_PERSONAL_SIGN_IN_ENDED);
  err.detail = String(cliText || '').trim().slice(0, 600);
  return err;
}

export async function runGeminiCli({
  cliCommand = 'gemini',
  model,
  thinking = 'high',
  options = {},
  attachments = [],
  prompt,
  workspacePath,
  onChunk,
  onActivity,
  signal,
}) {
  const orchMap = {
    'orchestrator-neon': 'gemini-4-neon',
    'orchestrator-carbon': 'gemini-4-carbon',
  };
  const resolvedCliModel = orchMap[model] || model;
  const args = ['-o', 'stream-json', '--skip-trust'];
  if (resolvedCliModel && resolvedCliModel !== 'auto' && resolvedCliModel !== 'default') {
    args.push('--model', resolvedCliModel);
  }

  const perm = options.permissionMode || 'default';
  if (perm === 'bypass') {
    args.push('--yolo');
  } else if (perm === 'auto') {
    args.push('--approval-mode', 'auto_edit');
  } else if (perm === 'plan') {
    args.push('--approval-mode', 'plan');
  }

  if (options.worktree) args.push('--worktree');
  if (options.sandbox) args.push('--sandbox');

  args.push('-p', '');
  const effectiveThinking = options.ultraCode ? 'xhigh' : thinking;
  const depthHint = `[Reasoning depth: ${effectiveThinking.toUpperCase()}]\n${buildPowerDirective(options)}${buildAttachmentNote(attachments)}`;

  let streamedText = '';
  let resultFallback = '';
  let plainFallback = '';
  let detectedLimit = null;
  let lastErrorMsg = '';
  let stderrText = '';
  let exitCode = 0;
  onActivity?.({ kind: 'phase', phase: 'reasoning', label: 'Starting Antigravity / Gemini…' });

  const gemStrip = fs.existsSync(path.join(os.homedir(), '.gemini', 'oauth_creds.json'))
    ? ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
    : [];

  try {
    const res = await spawnJsonlCli(cliCommand, args, {
      cwd: workspacePath,
      stdinText: depthHint + prompt,
      signal,
      stripEnvKeys: gemStrip,
      extraEnv: { GEMINI_CLI_TRUST_WORKSPACE: 'true' },
      onLine: (line) => {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          plainFallback += `${line}\n`;
          const lim = detectUsageLimit(line, { strict: true });
          if (lim) detectedLimit = lim;
          return;
        }

        if (ev.type === 'error' || ev.error) {
          const msg = ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : JSON.stringify(ev));
          lastErrorMsg = msg;
          const lim = detectUsageLimit(msg);
          if (lim) detectedLimit = lim;
        } else if (ev.type === 'tool_use' || ev.type === 'tool_call') {
          const label = formatToolDetail(ev.tool_name || ev.name || 'tool', ev.parameters || ev.args || ev.input);
          onActivity?.({ kind: 'tool', phase: 'research', toolName: ev.tool_name || ev.name || 'tool', label });
        } else if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
          onActivity?.({ kind: 'phase', phase: 'writing', label: 'Writing response…', ephemeral: true });
          streamedText += ev.content;
          onChunk?.(ev.content);
        } else if (typeof ev.delta === 'string') {
          streamedText += ev.delta;
          onChunk?.(ev.delta);
        } else if (ev.type === 'result' && typeof ev.response === 'string') {
          resultFallback = ev.response;
        }
      },
    });
    stderrText = res.stderr || '';
    exitCode = res.exitCode || 0;
    if (!detectedLimit && stderrText) detectedLimit = detectUsageLimit(stderrText);
  } catch (err) {
    const msg = String(err?.message || '');
    if (/no longer supported for Gemini Code Assist for individuals/i.test(msg)) {
      throw geminiPersonalSignInEnded(msg);
    }
    throw err;
  }

  let finalText = streamedText;
  if (!finalText && resultFallback) {
    finalText = resultFallback;
    onChunk?.(finalText);
  } else if (!finalText && plainFallback.trim()) {
    finalText = plainFallback.trim();
    onChunk?.(finalText);
  }

  const combinedErr = `${lastErrorMsg} ${stderrText}`.trim();
  if (!finalText && /no longer supported for Gemini Code Assist for individuals/i.test(combinedErr)) {
    throw geminiPersonalSignInEnded(combinedErr);
  }
  if (!finalText && !detectedLimit) {
    throw new Error(
      lastErrorMsg ||
        stderrText ||
        (exitCode !== 0
          ? `Gemini CLI exited with code ${exitCode}. ${GEMINI_CHECK_CONNECT}`
          : `Gemini CLI returned no output. ${GEMINI_CHECK_CONNECT}`)
    );
  }

  const tags = [effectiveThinking];
  if (perm !== 'default') tags.push(perm);
  if (options.ultraCode) tags.push('ultracode');
  return {
    text: finalText || (detectedLimit ? `Stopped due to Gemini usage limit (${detectedLimit.resetText}).` : ''),
    mode: 'cli',
    model: `${model || 'gemini-cli'} · ${tags.join(' · ')}`,
    usageLimit: detectedLimit,
  };
}

/** Antigravity's own CLI (agy). Same contract as the other run…Cli functions. */
export async function runAntigravityCli({
  model,
  thinking = 'high',
  options = {},
  attachments = [],
  prompt,
  workspacePath,
  onChunk,
  onActivity,
  signal,
  waitForExit = false,
}) {
  const effort = options.ultraCode ? 'max' : thinking;
  const permission = options.permissionMode || 'default';
  const args = buildAgyArgs({
    model,
    thinking: effort,
    permission,
    sandbox: Boolean(options.sandbox),
    families: getAgyFamilies(),
  });
  const content =
    buildPowerDirective(options) + buildAttachmentNote(attachments) + agyPermissionNote(permission) + prompt;
  const reader = createAgyReader({ onChunk, onActivity });
  onActivity?.({ kind: 'phase', phase: 'reasoning', label: 'Starting Antigravity…' });

  const { stderr, exitCode } = await spawnJsonlCli('agy', args, {
    cwd: workspacePath,
    stdinText: `${JSON.stringify({ event: 'user', message: { content } })}\n`,
    onLine: (line) => reader.push(line),
    isFinalLine: (line) => !waitForExit && line.startsWith('{"event":"result"') && line.includes('"status":"SUCCESS"'),
    signal,
  });

  const end = reader.finish();
  const usageLimit = end.usageLimit || (end.text ? null : detectUsageLimit(stderr));
  if (!end.text && !usageLimit) throw new Error(agyEmptyReplyMessage(end, stderr));
  // Half an answer followed by an error is still an error the user has to know about.
  if (end.text && (end.failed || exitCode !== 0) && !usageLimit) {
    const note = `\n\n**Antigravity stopped early:** ${agyEmptyReplyMessage(end, stderr)}`;
    onChunk?.(note);
    end.text += note;
  }
  const slug = resolveAgyModel(model, effort, getAgyFamilies());
  return {
    text: end.text || `Stopped due to an Antigravity usage limit (${usageLimit.resetText}).`,
    mode: 'cli',
    model: [slug || 'antigravity', permission !== 'default' ? permission : ''].filter(Boolean).join(' · '),
    usageLimit: usageLimit || null,
  };
}
