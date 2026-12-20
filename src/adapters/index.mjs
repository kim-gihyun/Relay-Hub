import { detectCli } from '../config.mjs';
import { runAnthropicApi, runGeminiApi, runOpenAiApi } from './api-adapters.mjs';
import { runClaudeCli, runCodexCli, runGeminiCli } from './cli-adapters.mjs';
import { runSimulatedAgent } from './sim-adapter.mjs';
import { enqueueWebJob, isWebBridgeReadyForAgent } from '../web-bridge.mjs';

const BASE_SYSTEM_PROMPT = `You are participating in Relay Hub, a unified workspace where Claude/Claude Code, ChatGPT/Codex, and Gemini/Antigravity collaborate on shared missions.
Always honor the provided Handoff Context, build directly on prior agents' work instead of starting over, and clearly highlight key outcomes under "Decisions:", "Ruled Out:", or "Next Steps:" when appropriate.`;

export function resolveAgentMode(agentCfg, agentId = null) {
  if (agentCfg.mode && agentCfg.mode !== 'auto') {
    return agentCfg.mode;
  }
  const cli = detectCli(agentCfg.cliCommand);
  if (agentId === 'gemini') {
    if (agentCfg.apiKey) return 'api';
    if (isWebBridgeReadyForAgent('gemini')) return 'web';
    if (cli.available) return 'cli';
    return 'sim';
  }
  if (cli.available) return 'cli';
  if (agentCfg.apiKey) return 'api';
  if (agentId && isWebBridgeReadyForAgent(agentId)) return 'web';
  return 'sim';
}

export function chooseSmartAgent(prompt, runtimeStatuses) {
  const lower = String(prompt || '').toLowerCase();
  const preferredOrder = [];

  if (/\b(test|review|audit|bug|edge case|refactor|benchmark|unit test)\b/.test(lower)) {
    preferredOrder.push('codex', 'claude', 'gemini');
  } else if (/\b(plan|architect|design|research|summarize|compare|roadmap|spec)\b/.test(lower)) {
    preferredOrder.push('gemini', 'claude', 'codex');
  } else {
    preferredOrder.push('claude', 'codex', 'gemini');
  }

  for (const id of preferredOrder) {
    const st = runtimeStatuses?.[id];
    if (st && (st.resolvedMode === 'api' || st.resolvedMode === 'cli' || st.resolvedMode === 'web')) {
      return id;
    }
  }
  return preferredOrder[0] || 'claude';
}

export async function executeAgentTurn({
  agentId,
  modelOverride = null,
  thinkingOverride = null,
  optionsOverride = null,
  attachments = [],
  cfg,
  compiledPrompt,
  userPrompt,
  handoffPacket,
  workspacePath,
  onChunk,
  onActivity,
  signal,
}) {
  const startedAt = Date.now();
  const agentCfg = cfg.agents[agentId];
  if (!agentCfg) throw new Error(`Unknown agent: ${agentId}`);

  const chosenModel = modelOverride || agentCfg.model;
  const chosenOptions = { ...(agentCfg.options || {}), ...(optionsOverride || {}) };
  const chosenThinking = chosenOptions.ultraCode
    ? 'max'
    : thinkingOverride || agentCfg.thinking || 'high';
  const mode = resolveAgentMode(agentCfg, agentId);

  const finalize = (res) => ({
    ...res,
    durationMs: Date.now() - startedAt,
    approxOutputTokens: Math.max(1, Math.ceil(String(res.text || '').length / 4)),
  });

  if (mode === 'web') {
    const webRes = await enqueueWebJob({
      agentId,
      prompt: compiledPrompt,
      signal,
      onActivity,
    });
    if (webRes.text) onChunk?.(webRes.text);
    return finalize(webRes);
  }

  if (mode === 'sim') {
    return finalize(
      await runSimulatedAgent({
        agentId,
        model: `${chosenModel} · ${chosenThinking}`,
        userPrompt,
        handoffPacket,
        onChunk,
        signal,
      })
    );
  }

  const runCli = async () => {
    if (agentId === 'claude') {
      return finalize(
        await runClaudeCli({
          cliCommand: agentCfg.cliCommand,
          model: chosenModel,
          thinking: chosenThinking,
          options: chosenOptions,
          attachments,
          prompt: compiledPrompt,
          workspacePath,
          onChunk,
          onActivity,
          signal,
        })
      );
    }
    if (agentId === 'codex') {
      return finalize(
        await runCodexCli({
          cliCommand: agentCfg.cliCommand,
          model: chosenModel,
          thinking: chosenThinking,
          options: chosenOptions,
          attachments,
          prompt: compiledPrompt,
          workspacePath,
          onChunk,
          onActivity,
          signal,
        })
      );
    }
    if (agentId === 'gemini') {
      return finalize(
        await runGeminiCli({
          cliCommand: agentCfg.cliCommand,
          model: chosenModel,
          thinking: chosenThinking,
          options: chosenOptions,
          attachments,
          prompt: compiledPrompt,
          workspacePath,
          onChunk,
          onActivity,
          signal,
        })
      );
    }
    throw new Error(`No CLI runner for ${agentId}`);
  };

  if (mode === 'cli') {
    try {
      return await runCli();
    } catch (cliErr) {
      if (agentId === 'gemini' && isWebBridgeReadyForAgent('gemini')) {
        onActivity?.('Switching to live Gemini Web tab…');
        const webRes = await enqueueWebJob({ agentId: 'gemini', prompt: compiledPrompt, signal, onActivity });
        if (webRes.text) onChunk?.(webRes.text);
        return finalize(webRes);
      }
      throw cliErr;
    }
  }

  if (mode === 'api') {
    try {
      if (agentId === 'claude') {
        return finalize(
          await runAnthropicApi({
            apiKey: agentCfg.apiKey,
            model: chosenModel,
            thinking: chosenThinking,
            attachments,
            systemPrompt: BASE_SYSTEM_PROMPT,
            prompt: compiledPrompt,
            onChunk,
            onActivity,
            signal,
          })
        );
      }
      if (agentId === 'codex') {
        return finalize(
          await runOpenAiApi({
            apiKey: agentCfg.apiKey,
            model: chosenModel,
            thinking: chosenThinking,
            attachments,
            systemPrompt: BASE_SYSTEM_PROMPT,
            prompt: compiledPrompt,
            onChunk,
            signal,
          })
        );
      }
      if (agentId === 'gemini') {
        return finalize(
          await runGeminiApi({
            apiKey: agentCfg.apiKey,
            model: chosenModel,
            thinking: chosenThinking,
            attachments,
            systemPrompt: BASE_SYSTEM_PROMPT,
            prompt: compiledPrompt,
            onChunk,
            onActivity,
            signal,
          })
        );
      }
    } catch (apiErr) {
      const msg = String(apiErr?.message || '');
      const isAuthErr = /401|authentication_error|invalid.?x-api-key|invalid_api_key/i.test(msg);
      if (isAuthErr && detectCli(agentCfg.cliCommand).available) {
        onActivity?.(`API key rejected — switching to ${agentId} CLI…`);
        return runCli();
      }
      throw apiErr;
    }
  }

  throw new Error(`Unsupported execution mode "${mode}" for agent "${agentId}"`);
}
