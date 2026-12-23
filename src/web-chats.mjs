// Chats that are not agents on this computer: ChatGPT, Claude, Claude Cowork and Gemini.
// Relay hands them a written brief and takes their answer back into the same thread, either
// through a tab connected with the browser extension or by copy and paste.
import os from 'node:os';
import { compileHandoffPacket } from './handoff.mjs';
import { isMac } from './platform.mjs';

export const WEB_CHATS = {
  chatgpt: { id: 'chatgpt', label: 'ChatGPT', agent: 'codex', tab: 'chatgpt', url: 'https://chatgpt.com/' },
  claude: { id: 'claude', label: 'Claude chat', agent: 'claude', tab: 'claude', url: 'https://claude.ai/new' },
  // Cowork lives in the Claude desktop app, which has no address Relay could open.
  cowork: { id: 'cowork', label: 'Claude Cowork', agent: 'claude', tab: null, url: null },
  gemini: { id: 'gemini', label: 'Gemini chat', agent: 'gemini', tab: 'gemini', url: 'https://gemini.google.com/app' },
};

const PLATFORM_LABELS = {
  chatgpt: 'ChatGPT',
  'chatgpt-web': 'ChatGPT',
  claude: 'Claude chat',
  'claude-web': 'Claude chat',
  'claude-code': 'Claude Code',
  'claude-cowork': 'Claude Cowork',
  codex: 'Codex',
  antigravity: 'Antigravity',
  'gemini-cli': 'Gemini CLI',
  gemini: 'Gemini chat',
  'gemini-web': 'Gemini chat',
};

/** The name people know an imported chat by. */
export const platformLabel = (platform) => PLATFORM_LABELS[String(platform || '').toLowerCase()] || null;

// The names agents have inside the app; a chat elsewhere knows them by these.
const AGENT_LABELS = { claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity' };

/** A pattern for one folder, however its slashes, spaces and link prefix are written. */
function folderPattern(folder) {
  const parts = String(folder || '').split(/[\\/]+/).filter(Boolean);
  if (parts.length < 2) return null; // a bare drive would match far too much
  const body = parts
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '(?: |%20)'))
    .join('[\\\\/]+');
  return `(?:file:\\/{2,3}|\\/)?(?:(?<=\\/)private\\/)?${body}(?![\\w-])`;
}

/**
 * Agents write full paths and file links into their replies. A chat outside this computer
 * cannot open them, and they give away the folder and the user name.
 */
export function withoutLocalPaths(text, workspace) {
  let out = String(text || '').replace(/\[([^\]\n]+)\]\(<?(?:file:|\/?[A-Za-z]:[\\/])[^)\n]*\)/g, '$1');
  // "/Users/1" is a folder on a Mac but a web route in code written on Windows.
  const mac = isMac || String(workspace || '').startsWith('/');
  if (mac) out = out.replace(/\[([^\]\n]+)\]\(<?\/(?:Users|Volumes|private|var|tmp)\/[^)\n]*\)/g, '$1');
  const project = folderPattern(workspace);
  if (project) {
    out = out.replace(new RegExp(`${project}[\\\\/]+(?=[\\w.@-])`, 'gi'), '');
    out = out.replace(new RegExp(project, 'gi'), 'the project folder');
  }
  const home = folderPattern(os.homedir());
  if (home) out = out.replace(new RegExp(home, 'gi'), '~');
  out = out.replace(/(?:file:\/{2,3}|\/)?\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`)]+/gi, '~');
  if (!mac) return out;
  // The look-behind leaves web addresses alone.
  out = out.replace(/(?:file:\/\/)?(?<![\w.:/-])\/Users\/[^/\s"'`)]+/g, '~');
  return out.replace(/(?<![\w.:/-])\/(?:private\/)?var\/folders\/[^\s"'`)]+/g, 'a temporary file');
}

const DEFAULT_REQUEST = 'Continue from where this conversation stands.';

/**
 * The text to give a web chat. It cannot see the folder or use Relay's tools, so unlike an
 * agent's handoff this says so, and leaves out everything only an agent could use.
 */
export function buildChatBrief(store, mission, chat, { request = '', redactSecrets = true } = {}) {
  const compiled = compileHandoffPacket(store, mission, {
    toAgent: chat.label,
    redactSecrets,
    withWorkspace: false,
  });
  const p = compiled.packet;
  const lines = [
    `I am moving a conversation from another AI to you. Read the background, then do the request at the end.`,
    `You cannot open my files, so ask me for any file you need, and give me finished text or code to copy.`,
  ];
  const list = (title, items) => {
    if (items?.length) lines.push('', `## ${title}`, ...items.map((item) => `- ${item}`));
  };
  lines.push('', `# ${p.mission_title}`);
  if (p.objective && p.objective !== p.mission_title) lines.push(p.objective);
  list('Decided', p.pinned_decisions);
  list('Already tried, does not work', p.ruled_out_approaches);
  list('Still open', p.open_tasks);
  list('Rules to keep to', p.constraints_and_preferences);
  list('Facts', p.known_facts);
  if (p.recent_turns.length) {
    lines.push('', '## The conversation so far (oldest first)');
    if (p.earlier_turns_left_out) lines.push(`(${p.earlier_turns_left_out} earlier messages are left out.)`);
    for (const t of p.recent_turns) lines.push('', `### ${t.role === 'user' ? 'Me' : AGENT_LABELS[t.agent] || t.agent}`, t.excerpt);
  }
  const background = withoutLocalPaths(lines.join('\n'), mission.workspace_path);
  const text = [background, '', '---', '## What I want from you now', String(request).trim() || DEFAULT_REQUEST].join('\n');
  return { text, approxTokens: Math.ceil(text.length / 4), redactedCount: compiled.redactionInfo.redactedCount };
}

/** Records in the thread that the work went to a web chat, so the reply has its question. */
export function saveSentToChat(store, mission, chat, { request = '', approxTokens = 0, viaTab = false } = {}) {
  const asked = String(request).trim() || DEFAULT_REQUEST;
  return store.addTurn({
    missionId: mission.id,
    role: 'handoff',
    agent: 'user',
    mode: 'web',
    content: asked,
    metadata: { toChat: chat.id, toLabel: chat.label, request: asked, approxTokens, viaTab },
  });
}

export function saveChatReply(store, mission, chat, text, { pasted = false, durationMs } = {}) {
  return store.addTurn({
    missionId: mission.id,
    role: 'assistant',
    agent: chat.agent,
    mode: 'web',
    model: '',
    content: text,
    metadata: { sourceChat: chat.id, sourceLabel: chat.label, pasted, ...(durationMs ? { durationMs } : {}) },
  });
}
