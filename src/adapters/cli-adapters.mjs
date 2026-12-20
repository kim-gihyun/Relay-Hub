import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR, ROOT_DIR, ensureDataDir } from '../config.mjs';
import { logEvent } from '../logger.mjs';
import { resolveDirectCliSpawn } from '../onboarding.mjs';
import { detectUsageLimit } from '../usage-limits.mjs';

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
  fs.writeFileSync(cfgPath, JSON.stringify(payload, null, 2), 'utf8');
  return cfgPath;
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

function spawnJsonlCli(
  command,
  args,
  { cwd, stdinText, onLine, onPlainChunk, signal, stripEnvKeys = [], extraEnv = {} }
) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...extraEnv };
    for (const k of stripEnvKeys) delete childEnv[k];
    const target = resolveDirectCliSpawn(command, args);
    const child = spawn(target.exe, target.args, {
      cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let rawStdout = '';
    let lineBuffer = '';
    let stderr = '';

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return reject(new Error('Aborted'));
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (onLine) {
        onLine(trimmed);
      } else {
        onPlainChunk?.(`${line}\n`);
      }
    };

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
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
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      logEvent('error', `cli:${command}`, 'Spawn error', err.message);
      reject(err);
    });

    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (lineBuffer.trim()) processLine(lineBuffer);
      const cleanedStderr = cleanCliStderr(stderr) || stderr.trim();
      if (code !== 0 && !rawStdout.trim()) {
        const errMsg = `${command} exited with code ${code}: ${cleanedStderr.slice(-520)}`;
        logEvent('error', `cli:${command}`, errMsg);
        return reject(new Error(errMsg));
      }
      resolve({ rawStdout: rawStdout.trim(), stderr: cleanedStderr, exitCode: code });
    });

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
  } else if (perm === 'auto') {
    args.push('--permission-mode', 'acceptEdits');
  } else if (perm === 'plan') {
    args.push('--permission-mode', 'plan');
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
  let thinkingBuf = '';
  let lastThinkEmit = 0;
  let needParagraphSep = false;

  const finalPrompt = buildPowerDirective(options) + buildAttachmentNote(attachments) + prompt;
  onActivity?.({ kind: 'phase', phase: 'reasoning', label: 'Starting Claude Code…' });

  const { stderr, exitCode } = await spawnJsonlCli(cliCommand, args, {
    cwd: workspacePath,
    stdinText: finalPrompt,
    signal,
    stripEnvKeys: ['ANTHROPIC_API_KEY'],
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
        for (const blk of ev.message.content) {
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
    args.push('-c', `model_reasoning_effort="${codexEffortMap[effectiveThinking]}"`);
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
    args.push('--sandbox', 'workspace-write', '--approve-for-me');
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
      throw new Error(
        'Google deprecated Gemini CLI personal OAuth without a GCP project. Click Connect → Antigravity → Get Free API Key (Google AI Studio) or Open Web.'
      );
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
    throw new Error(
      'Google deprecated Gemini CLI personal OAuth without a GCP project. Click Connect → Antigravity → Get Free API Key (Google AI Studio) or Open Web.'
    );
  }
  if (!finalText && !detectedLimit) {
    throw new Error(
      lastErrorMsg ||
        stderrText ||
        (exitCode !== 0
          ? `Gemini CLI exited with code ${exitCode}. Click Connect → Antigravity → Get Free API Key or Open Web.`
          : 'Gemini CLI returned no output. Click Connect → Antigravity → Get Free API Key or Open Web.')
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
