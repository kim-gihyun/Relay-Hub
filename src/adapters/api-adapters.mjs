async function consumeSseStream(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data:')) continue;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        onEvent(JSON.parse(dataStr));
      } catch {
        // ignore non-json SSE payload
      }
    }
  }
}

const ANTHROPIC_THINKING_BUDGETS = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32000,
};

const GEMINI_BUDGETS = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 24576,
  xhigh: 32768,
  max: 32768,
};

function appendTextAttachments(prompt, attachments = []) {
  const textAtts = (attachments || []).filter((a) => a && !a.isImage && a.text);
  if (!textAtts.length) return prompt;
  const blocks = textAtts.map(
    (a) => `### Uploaded File: ${a.name}${a.truncated ? ' (truncated)' : ''}\n\`\`\`\n${a.text}\n\`\`\``
  );
  return `${prompt}\n\n${blocks.join('\n\n')}`;
}

export async function runAnthropicApi({
  apiKey,
  model,
  thinking = 'high',
  attachments = [],
  systemPrompt,
  prompt,
  onChunk,
  signal,
}) {
  if (!apiKey) throw new Error('Anthropic API key is not configured.');
  const rawModel = model || 'claude-opus-5-5';
  const aliasMap = {
    default: 'claude-opus-5-5',
    fable: 'claude-fable-5-2',
    opus: 'claude-opus-5-5',
    opusplan: 'claude-opus-5-5',
    sonnet: 'claude-sonnet-5-5',
    haiku: 'claude-haiku-5-5',
  };
  const targetModel = (aliasMap[rawModel] || rawModel).replace(/\[1m\]$/i, '');
  const budget = ANTHROPIC_THINKING_BUDGETS[thinking] || 8192;

  const textPrompt = appendTextAttachments(prompt, attachments);
  const imageBlocks = (attachments || [])
    .filter((a) => a?.isImage && a.base64)
    .map((a) => ({
      type: 'image',
      source: { type: 'base64', media_type: a.mimeType || 'image/png', data: a.base64 },
    }));
  const userContent = imageBlocks.length
    ? [...imageBlocks, { type: 'text', text: textPrompt }]
    : textPrompt;

  const payload = {
    model: targetModel,
    max_tokens: budget + 4096,
    stream: true,
    system: systemPrompt,
    messages: [{ role: 'user', content: userContent }],
  };
  if (thinking && thinking !== 'off') {
    payload.thinking = { type: 'enabled', budget_tokens: budget };
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Anthropic API HTTP ${res.status}: ${body.slice(0, 300)}`);
  }

  let fullText = '';
  await consumeSseStream(res, (ev) => {
    if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
      fullText += ev.delta.text;
      onChunk?.(ev.delta.text);
    }
  });
  return { text: fullText, mode: 'api', model: `${targetModel} · ${thinking}` };
}

export async function runOpenAiApi({
  apiKey,
  model,
  thinking = 'high',
  attachments = [],
  systemPrompt,
  prompt,
  onChunk,
  signal,
}) {
  if (!apiKey) throw new Error('OpenAI API key is not configured.');
  const targetModel = model || 'gpt-6.3-astra';
  const isReasoning = /^(gpt-5|gpt-6|o1|o3|o4)/i.test(targetModel);
  const effortMap = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

  const textPrompt = appendTextAttachments(prompt, attachments);
  const imgParts = (attachments || [])
    .filter((a) => a?.isImage && a.base64)
    .map((a) => ({
      type: 'image_url',
      image_url: { url: `data:${a.mimeType || 'image/png'};base64,${a.base64}` },
    }));
  const userContent = imgParts.length
    ? [{ type: 'text', text: textPrompt }, ...imgParts]
    : textPrompt;

  const payload = {
    model: targetModel,
    stream: true,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
  };
  if (isReasoning && effortMap[thinking]) {
    payload.reasoning_effort = effortMap[thinking];
  }

  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`OpenAI API HTTP ${res.status}: ${body.slice(0, 300)}`);
  }

  let fullText = '';
  await consumeSseStream(res, (ev) => {
    const delta = ev.choices?.[0]?.delta?.content;
    if (delta) {
      fullText += delta;
      onChunk?.(delta);
    }
  });
  return { text: fullText, mode: 'api', model: `${targetModel} · ${thinking}` };
}

export async function runGeminiApi({
  apiKey,
  model,
  thinking = 'high',
  attachments = [],
  systemPrompt,
  prompt,
  onChunk,
  signal,
}) {
  if (!apiKey) throw new Error('Gemini API key is not configured.');
  const rawModel = model && model !== 'auto' ? model : 'gemini-4-neon';
  const orchMap = {
    'orchestrator-neon': 'gemini-4-neon',
    'orchestrator-carbon': 'gemini-4-carbon',
  };
  const targetModel = orchMap[rawModel] || rawModel;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    targetModel
  )}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

  const isGeminiModern = /^gemini-(3|4)/i.test(targetModel);
  const levelMap = { minimal: 'MINIMAL', low: 'LOW', medium: 'MEDIUM', high: 'HIGH', xhigh: 'XHIGH', max: 'XHIGH' };
  const thinkingConfig = isGeminiModern
    ? { thinkingLevel: levelMap[thinking] || 'HIGH' }
    : { thinkingBudget: GEMINI_BUDGETS[thinking] || 16384 };

  const textPrompt = appendTextAttachments(prompt, attachments);
  const userParts = [{ text: textPrompt }];
  for (const a of attachments || []) {
    if (a?.isImage && a.base64) {
      userParts.push({ inlineData: { mimeType: a.mimeType || 'image/png', data: a.base64 } });
    }
  }

  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: 'user', parts: userParts }],
      generationConfig: { thinkingConfig },
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${res.status}: ${body.slice(0, 300)}`);
  }

  let fullText = '';
  await consumeSseStream(res, (ev) => {
    const parts = ev.candidates?.[0]?.content?.parts || [];
    for (const p of parts) {
      if (p.text && !p.thought) {
        fullText += p.text;
        onChunk?.(p.text);
      }
    }
  });
  return { text: fullText, mode: 'api', model: `${targetModel} · ${thinking}` };
}
