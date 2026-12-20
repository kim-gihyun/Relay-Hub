import fs from 'node:fs';
import path from 'node:path';
import { scrubObject, scrubSecrets } from './scrubber.mjs';
import { inspectWorkspace, readWorkspaceFile } from './workspace.mjs';
import { readNativeAgentMemories } from './harvester.mjs';

let cachedNativeMems = { at: 0, items: [] };
function getNativeMemoriesCached() {
  const now = Date.now();
  if (now - cachedNativeMems.at > 60000) {
    cachedNativeMems = { at: now, items: readNativeAgentMemories({ maxPerSource: 650 }).slice(0, 6) };
  }
  return cachedNativeMems.items;
}

function compactText(text, maxLen = 420) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

export function compileHandoffPacket(
  store,
  mission,
  { fromAgent, toAgent, attachedFiles = [], redactSecrets = true } = {}
) {
  const recentTurns = store.getRecentTurns(mission.id, 10);
  const memories = store.listMemories({ missionId: mission.id, includeGlobal: true });
  const latestHandoff = store.getLatestHandoff(mission.id);
  const workspaceInfo = inspectWorkspace(mission.workspace_path);

  const decisions = memories
    .filter((m) => m.category === 'decision' || m.pinned)
    .slice(0, 10)
    .map((m) => `[${m.source_agent}] ${m.content}`);

  const ruledOut = memories
    .filter((m) => m.category === 'rejected')
    .slice(0, 8)
    .map((m) => `[${m.source_agent}] ${m.content}`);

  const openTasks = memories
    .filter((m) => m.category === 'task')
    .slice(0, 10)
    .map((m) => m.content);

  const constraints = memories
    .filter((m) => m.category === 'constraint' || m.category === 'preference')
    .slice(0, 8)
    .map((m) => m.content);

  const facts = memories
    .filter((m) => m.category === 'fact' && !m.pinned)
    .slice(0, 8)
    .map((m) => m.content);

  const conversationTrail = recentTurns
    .filter((t) => t.role !== 'handoff')
    .map((t) => ({
      turn_id: t.id,
      role: t.role,
      agent: t.agent,
      timestamp: t.created_at,
      excerpt: compactText(t.content, 550),
    }));

  const fileSnippets = [];
  if (mission.workspace_path && Array.isArray(attachedFiles)) {
    for (const rel of attachedFiles.slice(0, 6)) {
      try {
        const fileObj = readWorkspaceFile(mission.workspace_path, rel, 12000);
        if (fileObj) fileSnippets.push(fileObj);
      } catch {
        // skip unreadable attachment
      }
    }
  }

  const lastAgentTurn = [...recentTurns].reverse().find((t) => t.role === 'assistant');
  const resolvedFrom = fromAgent || lastAgentTurn?.agent || mission.active_agent || 'user';

  let summary = '';
  if (lastAgentTurn) {
    summary = `Last active agent (${resolvedFrom}) left off at: ${compactText(lastAgentTurn.content, 260)}`;
  } else if (latestHandoff) {
    summary = latestHandoff.summary;
  } else {
    summary = mission.objective || `Mission "${mission.title}" initialized.`;
  }

  let packet = {
    protocol: 'relay-handoff/v1',
    mission_id: mission.id,
    mission_title: mission.title,
    objective: mission.objective || mission.title,
    from_agent: resolvedFrom,
    to_agent: toAgent || 'any',
    generated_at: new Date().toISOString(),
    summary,
    pinned_decisions: decisions,
    ruled_out_approaches: ruledOut,
    open_tasks: openTasks,
    constraints_and_preferences: constraints,
    known_facts: facts,
    native_agent_memories: getNativeMemoriesCached().map((m) => ({
      agent: m.agent,
      label: m.label,
      excerpt: compactText(m.excerpt, 480),
    })),
    workspace_snapshot: {
      workspace_path: workspaceInfo.workspacePath,
      is_git_repo: workspaceInfo.isGitRepo,
      branch: workspaceInfo.branch,
      modified_files: workspaceInfo.modifiedFiles.slice(0, 20),
      diff_summary: compactText(workspaceInfo.diffSummary, 600),
    },
    attached_files: fileSnippets.map((f) => ({
      path: f.path,
      truncated: f.truncated,
      content: f.content,
    })),
    recent_turns: conversationTrail,
    deep_history_refs: {
      mcp_server: 'relay-hub',
      hint: 'Use Relay MCP tools (search_chats, get_turn, read_memory, save_memory, save_handoff) to inspect full prior turns or persist new decisions.',
    },
  };

  let redactionInfo = { redactedCount: 0, types: [] };
  if (redactSecrets) {
    const scrubbed = scrubObject(packet);
    packet = scrubbed.value;
    redactionInfo = { redactedCount: scrubbed.redactedCount, types: scrubbed.types };
  }

  const approxTokens = Math.ceil(JSON.stringify(packet).length / 4);
  return {
    packet,
    summary: redactSecrets ? scrubSecrets(summary).text : summary,
    approxTokens,
    redactionInfo,
  };
}

export function formatHandoffPrompt(packet, userPrompt) {
  const lines = [
    `# Relay Cross-Agent Handoff Context`,
    `You are taking over or collaborating on mission "${packet.mission_title}" (${packet.mission_id}).`,
    `Previous agent: ${packet.from_agent} -> Active agent: ${packet.to_agent}`,
    ``,
    `## Mission Objective`,
    packet.objective || '(Not specified)',
  ];

  if (packet.pinned_decisions?.length) {
    lines.push('', '## Pinned Decisions & Shared Memory');
    for (const d of packet.pinned_decisions) lines.push(`- ${d}`);
  }
  if (packet.ruled_out_approaches?.length) {
    lines.push('', '## Ruled Out / Dead Ends (Do Not Repeat)');
    for (const r of packet.ruled_out_approaches) lines.push(`- ${r}`);
  }
  if (packet.open_tasks?.length) {
    lines.push('', '## Open Tasks');
    for (const t of packet.open_tasks) lines.push(`- [ ] ${t}`);
  }
  if (packet.constraints_and_preferences?.length) {
    lines.push('', '## User Preferences & Constraints');
    for (const c of packet.constraints_and_preferences) lines.push(`- ${c}`);
  }
  if (packet.known_facts?.length) {
    lines.push('', '## Known Project Facts');
    for (const f of packet.known_facts) lines.push(`- ${f}`);
  }
  if (packet.native_agent_memories?.length) {
    lines.push('', '## Native Agent Memories (Claude / Codex / Gemini)');
    for (const m of packet.native_agent_memories) {
      lines.push(`- [${m.agent} · ${m.label}]: ${m.excerpt}`);
    }
  }
  if (packet.workspace_snapshot?.workspace_path) {
    lines.push('', '## Workspace Snapshot');
    lines.push(`- Path: ${packet.workspace_snapshot.workspace_path}`);
    if (packet.workspace_snapshot.branch) {
      lines.push(`- Git branch: ${packet.workspace_snapshot.branch}`);
    }
    if (packet.workspace_snapshot.modified_files?.length) {
      const files = packet.workspace_snapshot.modified_files
        .map((f) => `${f.status} ${f.path}`)
        .join(', ');
      lines.push(`- Modified files: ${files}`);
    }
  }
  if (packet.recent_turns?.length) {
    lines.push('', '## Recent Cross-Agent Conversation');
    for (const t of packet.recent_turns) {
      lines.push(`- [${t.agent} | ${t.role} | ${t.turn_id}]: ${t.excerpt}`);
    }
  }
  if (packet.attached_files?.length) {
    lines.push('', '## Attached Workspace Files');
    for (const f of packet.attached_files) {
      lines.push(`### ${f.path}${f.truncated ? ' (truncated)' : ''}`, '```', f.content, '```');
    }
  }

  lines.push(
    '',
    '## Instructions for Continuity',
    'Continue seamlessly from where the previous agent left off. Do not repeat completed work or ruled-out dead ends. Keep your answer direct and actionable. Label key outcomes under "Decisions:", "Ruled Out:", or "Next Steps:" so Relay can persist them to shared memory.',
    '',
    '---',
    `## Current User Request`,
    userPrompt
  );

  return lines.join('\n');
}

export function exportWorkspaceContextFiles(store, mission) {
  if (!mission?.workspace_path || !fs.existsSync(mission.workspace_path)) return null;
  const relayDir = path.join(mission.workspace_path, '.relay');
  try {
    fs.mkdirSync(relayDir, { recursive: true });
    const { packet } = compileHandoffPacket(store, mission, {
      toAgent: 'any',
      redactSecrets: true,
    });
    const handoffMd = formatHandoffPrompt(
      packet,
      '(Read this file when continuing work in another tool such as Claude Code, Codex, Gemini CLI, or Antigravity.)'
    );
    const handoffPath = path.join(relayDir, 'HANDOFF.md');
    fs.writeFileSync(handoffPath, handoffMd, 'utf8');

    const memories = store.listMemories({ missionId: mission.id, includeGlobal: true });
    const memLines = [
      `# Shared Agent Memory — ${mission.title}`,
      `Updated: ${new Date().toISOString()}`,
      '',
      ...memories.map(
        (m) =>
          `- [${m.scope}/${m.category}] (${m.source_agent})${m.pinned ? ' ★' : ''}: ${m.content}`
      ),
    ];
    const memoryPath = path.join(relayDir, 'MEMORY.md');
    fs.writeFileSync(memoryPath, memLines.join('\n'), 'utf8');
    return { handoffPath, memoryPath };
  } catch {
    return null;
  }
}
