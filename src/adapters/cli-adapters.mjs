import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR, ROOT_DIR, ensureDataDir } from '../config.mjs';
import { logEvent } from '../logger.mjs';
import { resolveDirectCliSpawn } from '../onboarding.mjs';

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

function spawnJsonlCli(command, args, { cwd, stdinText, onLine, onPlainChunk, signal, stripEnvKeys = [], extraEnv = {} }) {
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
      if (code !== 0 && !rawStdout.trim()) {
        const cleaned = cleanCliStderr(stderr) || stderr.trim();
        const errMsg = `${command} exited with code ${code}: ${cleaned.slice(-520)}`;
        logEvent('error', `cli:${command}`, errMsg);
        return reject(new Error(errMsg));
      }
      resolve({ rawStdout: rawStdout.trim(), stderr: stderr.trim() });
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
  const lines = ['[Attached local files/images — inspect directly if needed:]'];
  for (const a of attachments) {
    if (a?.path) lines.push(`- ${a.name} (${a.mimeType || 'file'}): ${a.path}`);
    if (!a?.isImage && a?.text) {
      lines.push('```', a.text.slice(0, 12000), '```');
    }
  }
  return `${lines.join('\n')}\n\n`;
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
    onActivity?.('Running Claude UltraReview…');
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
  let resultFallback = '';
  let plainFallback = '';

  const finalPrompt = buildPowerDirective(options) + buildAttachmentNote(attachments) + prompt;
  onActivity?.('Thinking…');

  await spawnJsonlCli(cliCommand, args, {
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
        return;
      }

      if (ev.type === 'stream_event' && ev.event) {
        const inner = ev.event;
        if (inner.type === 'content_block_start') {
          if (inner.content_block?.type === 'tool_use') {
            onActivity?.(`Using ${inner.content_block.name || 'tool'}…`);
          } else if (inner.content_block?.type === 'thinking') {
            onActivity?.('Thinking…');
          }
        } else if (inner.type === 'content_block_delta') {
          if (inner.delta?.type === 'text_delta' && inner.delta.text) {
            streamedText += inner.delta.text;
            onChunk?.(inner.delta.text);
          }
        }
      } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        for (const blk of ev.message.content) {
          if (blk.type === 'tool_use') {
            onActivity?.(`Running ${blk.name || 'tool'}…`);
          }
        }
      } else if (ev.type === 'result' && typeof ev.result === 'string') {
        resultFallback = ev.result;
      }
    },
  });

  let finalText = streamedText;
  if (!finalText && resultFallback) {
    finalText = resultFallback;
    onChunk?.(finalText);
  } else if (!finalText && plainFallback.trim()) {
    finalText = plainFallback.trim();
    onChunk?.(finalText);
  }

  const tags = [effectiveThinking];
  if (perm !== 'default') tags.push(perm);
  if (options.ultraCode) tags.push('ultracode');
  return { text: finalText, mode: 'cli', model: `${model || 'claude-cli'} · ${tags.join(' · ')}` };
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
}) {
  const args = ['exec', '--skip-git-repo-check', '--json'];
  for (const a of attachments || []) {
    if (a?.isImage && a.path) {
      args.push('--image', a.path);
    }
  }
  if (model && model !== 'auto' && model !== 'default') {
    args.push('--model', model);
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

  const perm = options.permissionMode || 'default';
  if (perm === 'bypass') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (perm === 'auto') {
    args.push('--approve-for-me');
  } else if (perm === 'plan') {
    args.push('--sandbox', 'read-only');
  } else {
    args.push('--sandbox', 'workspace-write');
  }

  if (options.subagents || options.ultraCode) args.push('--subagents');
  if (options.worktree) args.push('--worktree');

  let finalText = '';
  let plainFallback = '';

  if (options.reviewMode) {
    args.push('review');
    onActivity?.('Running Codex review…');
  } else {
    args.push('-');
    onActivity?.('Reasoning…');
  }

  const finalPrompt = options.reviewMode
    ? ''
    : buildPowerDirective(options) + buildAttachmentNote(attachments) + prompt;

  const codexStrip = fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'))
    ? ['OPENAI_API_KEY']
    : [];

  await spawnJsonlCli(cliCommand, args, {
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
        return;
      }

      const item = ev.item || {};
      if (ev.type === 'item.started') {
        if (item.type === 'command_execution') {
          const cmd = String(item.command || '').slice(0, 44);
          onActivity?.(cmd ? `Running: ${cmd}…` : 'Running command…');
        } else if (item.type === 'file_change') {
          onActivity?.('Editing files…');
        } else if (item.type === 'reasoning') {
          onActivity?.('Reasoning…');
        } else if (item.type === 'mcp_tool_call') {
          onActivity?.(`MCP: ${item.tool || 'tool'}…`);
        }
      } else if (ev.type === 'item.completed') {
        if (item.type === 'agent_message' || item.type === 'message') {
          const txt =
            typeof item.text === 'string'
              ? item.text
              : Array.isArray(item.content)
                ? item.content.map((c) => c.text || '').join('\n')
                : '';
          if (txt) {
            const sep = finalText ? '\n\n' : '';
            finalText += sep + txt;
            onChunk?.(sep + txt);
          }
        }
      } else if (ev.type === 'agent_message_delta' && ev.delta) {
        finalText += ev.delta;
        onChunk?.(ev.delta);
      }
    },
  });

  if (!finalText && plainFallback.trim()) {
    finalText = plainFallback.trim();
    onChunk?.(finalText);
  }

  const tags = [effectiveThinking];
  if (perm !== 'default') tags.push(perm);
  if (options.ultraCode) tags.push('ultracode');
  return {
    text: finalText,
    mode: 'cli',
    model: `${model || 'codex-cli'} · ${options.reviewMode ? 'review' : tags.join(' · ')}`,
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
  onActivity?.('Thinking…');

  const gemStrip = fs.existsSync(path.join(os.homedir(), '.gemini', 'oauth_creds.json'))
    ? ['GEMINI_API_KEY', 'GOOGLE_API_KEY']
    : [];

  try {
    await spawnJsonlCli(cliCommand, args, {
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
          return;
        }

        if (ev.type === 'tool_use' || ev.type === 'tool_call') {
          onActivity?.(`Using ${ev.tool_name || ev.name || 'tool'}…`);
        } else if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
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
  } catch (err) {
    const msg = String(err?.message || '');
    if (/no longer supported for Gemini Code Assist for individuals/i.test(msg)) {
      throw new Error(
        'Google deprecated Gemini CLI personal OAuth without a GCP project. Click Connect → Gemini → Open Web (free/paid gemini.google.com tab) or paste a free Google AI Studio API key.'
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

  const tags = [effectiveThinking];
  if (perm !== 'default') tags.push(perm);
  if (options.ultraCode) tags.push('ultracode');
  return { text: finalText, mode: 'cli', model: `${model || 'gemini-cli'} · ${tags.join(' · ')}` };
}
