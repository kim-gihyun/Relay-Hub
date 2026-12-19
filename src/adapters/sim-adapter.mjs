const AGENT_PERSONAS = {
  claude: {
    name: 'Claude / Claude Code',
    strength: 'architecture, careful implementation, and codebase edits',
    setupHint: 'Add an Anthropic API key in Settings or sign into `claude` CLI.',
  },
  codex: {
    name: 'ChatGPT / Codex',
    strength: 'edge-case review, test generation, and rapid prototyping',
    setupHint: 'Sign into `codex login` or add an OpenAI API key in Settings.',
  },
  gemini: {
    name: 'Gemini / Antigravity',
    strength: 'long-context synthesis, planning, and cross-file analysis',
    setupHint: 'Sign into `gemini` CLI or add a Gemini API key in Settings.',
  },
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function runSimulatedAgent({ agentId, model, userPrompt, handoffPacket, onChunk, signal }) {
  const persona = AGENT_PERSONAS[agentId] || AGENT_PERSONAS.claude;
  const prevAgent = handoffPacket?.from_agent || 'none';
  const priorTurns = handoffPacket?.recent_turns?.length || 0;
  const decisions = handoffPacket?.pinned_decisions || [];
  const tasks = handoffPacket?.open_tasks || [];
  const files = handoffPacket?.attached_files || [];
  const modified = handoffPacket?.workspace_snapshot?.modified_files || [];

  const sections = [
    `> **[Local Handoff Simulator — ${persona.name}]**  \n> No live API key or CLI is active for \`${agentId}\` yet, so Relay is demonstrating the exact cross-agent handoff payload it would receive. *${persona.setupHint}*`,
    '',
    `### Handoff Received`,
    `- **Continued from:** \`${prevAgent}\` (${priorTurns} prior turn${priorTurns === 1 ? '' : 's'} in shared history)`,
    `- **Mission:** ${handoffPacket?.mission_title || 'Active Mission'}`,
    `- **Shared decisions loaded:** ${decisions.length} | **Open tasks:** ${tasks.length} | **Attached files:** ${files.length}`,
  ];

  if (modified.length > 0) {
    sections.push(
      `- **Workspace git changes seen:** ${modified.slice(0, 5).map((f) => `\`${f.status} ${f.path}\``).join(', ')}`
    );
  }
  if (decisions.length > 0) {
    sections.push('', '**Active Pinned Decisions Seen:**', ...decisions.slice(0, 3).map((d) => `- ${d}`));
  }

  sections.push(
    '',
    `### Simulated ${persona.name} Response`,
    `Focusing on **${persona.strength}** for your request:`,
    `> "${userPrompt.slice(0, 240)}"`,
    '',
    `1. Picked up shared context from \`${prevAgent}\` without repeating prior setup.`,
    `2. Cross-checked ${files.length ? `attached file(s): ${files.map((f) => `\`${f.path}\``).join(', ')}` : 'current workspace snapshot and shared memory'}.`,
    `3. Ready to hand off cleanly to another agent—try **Continue with** below or \`/chain @gemini -> @claude -> @codex\`.`,
    '',
    `Decisions:`,
    `- ${persona.name} verified continuity from ${prevAgent} on "${handoffPacket?.mission_title || 'mission'}".`,
    '',
    `Next Steps:`,
    `- Connect a live API key or CLI for ${agentId} in Settings to replace simulated output with live model execution.`
  );

  const fullText = sections.join('\n');
  const tokens = fullText.split(/(\s+)/);
  let assembled = '';
  for (let i = 0; i < tokens.length; i += 4) {
    if (signal?.aborted) throw new Error('Aborted');
    const piece = tokens.slice(i, i + 4).join('');
    assembled += piece;
    onChunk?.(piece);
    await sleep(14);
  }
  return { text: assembled, mode: 'sim', model: model ? `${model} (sim)` : `${agentId}-simulator` };
}
