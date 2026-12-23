import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDataDir } from './config.mjs';

export const BUILTIN_PLAYBOOKS = [
  {
    id: 'ship',
    command: '/ship',
    label: 'Ship Feature',
    description: 'Gemini plans → Claude builds → Codex reviews & tests',
    mode: 'chain',
    agents: ['gemini', 'claude', 'codex'],
    promptTemplate: '{{input}}',
    builtin: true,
  },
  {
    id: 'consensus',
    command: '/consensus',
    label: 'Consensus Debate',
    description: 'All 3 answer independently, then synthesize one best answer',
    mode: 'consensus',
    agents: ['claude', 'codex', 'gemini'],
    promptTemplate: '{{input}}',
    builtin: true,
  },
  {
    id: 'debug',
    command: '/debug',
    label: 'Parallel Debug',
    description: 'Claude & Codex hunt root cause → Gemini synthesizes fix',
    mode: 'consensus',
    agents: ['claude', 'codex'],
    synthesizer: 'gemini',
    promptTemplate: 'Diagnose the root cause, identify edge cases, and propose the minimal verified fix for:\n\n{{input}}',
    builtin: true,
  },
  {
    id: 'second-opinion',
    command: '/second-opinion',
    label: 'Second Opinion',
    description: 'Ask a different agent to critique the previous reply',
    mode: 'second_opinion',
    agents: ['codex'],
    promptTemplate:
      'Act as an adversarial senior reviewer. Critique the previous agent response above—find blind spots, hidden bugs, missing edge cases, or simpler alternatives. {{input}}',
    builtin: true,
  },
  {
    // Listed here so it shows up when you type "/". The chat handler reads /split itself
    // (public/split.js) before any playbook is looked up.
    id: 'split',
    command: '/split',
    label: 'Split Work',
    description: 'A different task per AI: "@claude …" and "@codex …" on their own lines, or just the job and one AI divides it',
    mode: 'split',
    agents: ['claude', 'codex', 'gemini'],
    promptTemplate: '{{input}}',
    builtin: true,
  },
];

function getPlaybooksFile() {
  ensureDataDir();
  return path.join(DATA_DIR, 'playbooks.json');
}

export function listPlaybooks() {
  let custom = [];
  const file = getPlaybooksFile();
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) custom = parsed;
    } catch {
      custom = [];
    }
  }
  return [...BUILTIN_PLAYBOOKS, ...custom];
}

export function saveCustomPlaybook({ command, label, description = '', mode = 'chain', agents = ['gemini', 'claude'], promptTemplate = '{{input}}' }) {
  const normCmd = String(command || '')
    .trim()
    .toLowerCase()
    .replace(/^\/?/, '/');
  if (!/^\/[a-z0-9_-]{2,24}$/.test(normCmd)) {
    throw new Error('Command must look like /my-workflow (letters, numbers, - or _)');
  }
  const file = getPlaybooksFile();
  let custom = [];
  if (fs.existsSync(file)) {
    try {
      custom = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      custom = [];
    }
  }
  const id = normCmd.slice(1);
  const entry = {
    id,
    command: normCmd,
    label: String(label || id).trim(),
    description: String(description || '').trim(),
    mode: ['chain', 'compare', 'consensus', 'single'].includes(mode) ? mode : 'chain',
    agents: Array.isArray(agents) && agents.length ? agents : ['claude'],
    promptTemplate: promptTemplate || '{{input}}',
    builtin: false,
  };
  custom = custom.filter((p) => p.command !== normCmd);
  custom.push(entry);
  fs.writeFileSync(file, JSON.stringify(custom, null, 2), 'utf8');
  return entry;
}

export function deleteCustomPlaybook(id) {
  const file = getPlaybooksFile();
  if (!fs.existsSync(file)) return false;
  try {
    const custom = JSON.parse(fs.readFileSync(file, 'utf8'));
    const next = custom.filter((p) => p.id !== id);
    fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
    return next.length !== custom.length;
  } catch {
    return false;
  }
}
