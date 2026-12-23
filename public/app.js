import { COPY_KEYS, isComposingKey } from './platform.js';
import { escapeHtml, renderMarkdown } from './markdown.js';
import { initStarfield } from './particles.js';
import { initSetup } from './setup.js';
import { initSendTo, sentToChatHtml } from './send-to.js';
import { SPLIT_MAX_TASKS, assignSplitTasks, detectSplit } from './split.js';

const starfield = initStarfield(document.getElementById('starfield-canvas'));

const AGENT_META = {
  claude: { name: 'Claude Code', short: 'Claude Code', dot: 'dot-claude' },
  codex: { name: 'Codex', short: 'Codex', dot: 'dot-codex' },
  gemini: { name: 'Antigravity', short: 'Antigravity', dot: 'dot-gemini' },
  auto: { name: 'Smart Router', short: 'Auto', dot: 'dot-gemini' },
  user: { name: 'You', short: 'You', dot: 'dot-user' },
};

const THINKING_OPTIONS = [
  { id: 'minimal', label: 'Minimal', short: 'Min', level: 1 },
  { id: 'low', label: 'Low', short: 'Low', level: 2 },
  { id: 'medium', label: 'Medium', short: 'Med', level: 3 },
  { id: 'high', label: 'High', short: 'High', level: 4 },
  { id: 'xhigh', label: 'Extra High', short: 'XHigh', level: 5 },
  { id: 'max', label: 'Max', short: 'Max', level: 6 },
];

const PERM_OPTIONS = [
  { id: 'plan', label: 'Read only', short: 'Read only', sub: 'Looks and plans, changes nothing' },
  { id: 'default', label: 'Edit files', short: 'Edits', sub: 'Changes files. Only Codex runs commands, in its sandbox' },
  { id: 'auto', label: 'Auto', short: 'Auto', sub: 'Also runs commands. Each AI checks risky ones itself' },
  { id: 'bypass', label: 'Full access', short: 'Full access', sub: 'Runs anything without checks' },
];

const CAPABILITY_TOGGLES = [
  { key: 'ultraCode', label: 'UltraCode', sub: 'Max effort + deep autonomy', agents: ['claude', 'codex', 'gemini'] },
  { key: 'worktree', label: 'Git Worktree', sub: 'Isolated branch per run', agents: ['claude', 'codex', 'gemini'] },
  { key: 'subagents', label: 'Subagents', sub: 'Multi-agent delegation', agents: ['claude', 'codex', 'gemini'] },
  { key: 'reviewMode', label: 'Code Review', sub: 'UltraReview / diff audit', agents: ['claude', 'codex', 'gemini'] },
  { key: 'connectors', label: 'Connectors', sub: 'Gmail, Drive and your other Claude tools. Slower start', agents: ['claude'] },
  { key: 'chrome', label: 'Chrome Browser', sub: 'Browser tool integration', agents: ['claude'] },
  { key: 'sandbox', label: 'Sandbox', sub: 'Isolated command sandbox', agents: ['gemini'] },
];

const DEFAULT_OPTS = {
  permissionMode: 'default',
  ultraCode: false,
  worktree: false,
  subagents: false,
  reviewMode: false,
  chrome: false,
  connectors: false,
  sandbox: false,
};

const FALLBACK_MODELS = {
  claude: [
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
    { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  ],
  codex: [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  ],
  gemini: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
    { id: 'orchestrator-neon', label: 'Orchestrator (Neon)' },
  ],
};

const MODE_WORDS = { cli: 'Ready', api: 'API key', web: 'Browser tab', sim: 'Demo' };

const REAL_AGENTS = ['claude', 'codex', 'gemini'];

// Who a split task can go to. "others" is every connected agent without a task of its own.
const SPLIT_TARGETS = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'gemini', label: 'Antigravity' },
  { id: 'others', label: 'Everyone else' },
];

function renderDepthBarsHtml(level) {
  const heights = [4, 5, 7, 8, 10, 11];
  return heights
    .map((h, idx) => `<i style="height:${h}px" class="${idx < level ? 'on' : ''}"></i>`)
    .join('');
}

const CHECK_SVG = `<svg class="popover-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M3.5 8.5 6.5 11.5 12.5 5" stroke-linecap="round" stroke-linejoin="round"></path></svg>`;

const state = {
  status: null,
  missions: [],
  activeMissionId: null,
  activeMission: null,
  turns: [],
  memories: [],
  workspaceInfo: null,
  externalSessions: [],
  selectedAgent: 'claude',
  selectedModels: {
    claude: 'claude-opus-5-6',
    codex: 'gpt-6.3-astra',
    gemini: 'gemini-4-neon',
  },
  selectedThinking: {
    claude: 'high',
    codex: 'high',
    gemini: 'high',
  },
  agentOptions: {
    claude: { ...DEFAULT_OPTS },
    codex: { ...DEFAULT_OPTS },
    gemini: { ...DEFAULT_OPTS },
  },
  compareMode: false,
  consensusMode: false,
  // Split work: a different task per agent, sent together (see split.js for the typed form).
  splitMode: false,
  split: { rows: [], order: 'parallel', summarize: false, auto: false },
  attachedFiles: [],
  uploadedAttachments: [],
  playbooks: [],
  diffContext: null,
  availableUpdate: null,
  streaming: false,
  run: null, // the run this window is showing: { missionId, viewer }
  runs: new Map(), // every chat with agents at work: missionId -> run
  unread: new Set(), // chats that finished while another one was open
};

const el = {
  shell: document.querySelector('.app-shell'),
  missionList: document.getElementById('mission-list'),
  agentStatusList: document.getElementById('agent-status-list'),
  missionTitleInput: document.getElementById('mission-title-input'),
  headerWorkspacePill: document.getElementById('header-workspace-pill'),
  headerBranchPill: document.getElementById('header-branch-pill'),
  chatStream: document.getElementById('chat-stream'),
  liveAgentsBar: document.getElementById('live-agents-bar'),
  composerLimitBanner: document.getElementById('composer-limit-banner'),
  attachedFilesBar: document.getElementById('attached-files-bar'),
  routingHint: document.getElementById('routing-hint'),
  promptInput: document.getElementById('prompt-input'),
  chatForm: document.getElementById('chat-form'),
  btnSend: document.getElementById('btn-send'),
  btnStop: document.getElementById('btn-stop'),
  modelPopoverWrap: document.getElementById('model-popover-wrap'),
  btnModelMenu: document.getElementById('btn-model-menu'),
  modelTriggerLabel: document.getElementById('model-trigger-label'),
  modelPopover: document.getElementById('model-popover'),
  modelFilterInput: document.getElementById('model-filter-input'),
  modelPopoverList: document.getElementById('model-popover-list'),
  customModelInput: document.getElementById('custom-model-input'),
  btnApplyCustomModel: document.getElementById('btn-apply-custom-model'),
  thinkingPopoverWrap: document.getElementById('thinking-popover-wrap'),
  btnThinkingMenu: document.getElementById('btn-thinking-menu'),
  thinkingTriggerBars: document.getElementById('thinking-trigger-bars'),
  thinkingTriggerLabel: document.getElementById('thinking-trigger-label'),
  thinkingPopover: document.getElementById('thinking-popover'),
  thinkingPopoverList: document.getElementById('thinking-popover-list'),
  modePopoverWrap: document.getElementById('mode-popover-wrap'),
  btnTeamMenu: document.getElementById('btn-team-menu'),
  teamTriggerLabel: document.getElementById('team-trigger-label'),
  teamPopover: document.getElementById('team-popover'),
  btnWebchatMenu: document.getElementById('btn-webchat-menu'),
  webchatPopover: document.getElementById('webchat-popover'),
  btnModeMenu: document.getElementById('btn-mode-menu'),
  modeTriggerLabel: document.getElementById('mode-trigger-label'),
  modePopover: document.getElementById('mode-popover'),
  modePermList: document.getElementById('mode-perm-list'),
  modeTogglesList: document.getElementById('mode-toggles-list'),
  splashVeil: document.getElementById('splash-veil'),
  btnCompare: document.getElementById('btn-compare-mode'),
  btnConsensus: document.getElementById('btn-consensus-mode'),
  btnChain: document.getElementById('btn-chain-preset'),
  btnSplit: document.getElementById('btn-split-mode'),
  splitPanel: document.getElementById('split-panel'),
  splitRows: document.getElementById('split-rows'),
  splitNote: document.getElementById('split-note'),
  btnSplitAdd: document.getElementById('btn-split-add'),
  btnSplitClose: document.getElementById('btn-split-close'),
  splitSummarize: document.getElementById('split-summarize'),
  splitSummarizeLabel: document.getElementById('split-summarize-label'),
  splitAuto: document.getElementById('split-auto'),
  splitAutoLabel: document.getElementById('split-auto-label'),
  splitHint: document.getElementById('split-hint'),
  btnOpenConnect: document.getElementById('btn-open-connect'),
  btnSyncMcpInline: document.getElementById('btn-sync-mcp-inline'),
  btnUploadFile: document.getElementById('btn-upload-file'),
  fileUploadInput: document.getElementById('file-upload-input'),
  slashPopover: document.getElementById('slash-popover'),
  diffDialog: document.getElementById('diff-dialog'),
  diffDialogTitle: document.getElementById('diff-dialog-title'),
  diffViewerBody: document.getElementById('diff-viewer-body'),
  btnCloseDiff: document.getElementById('btn-close-diff'),
  btnDoneDiff: document.getElementById('btn-done-diff'),
  btnDiffApply: document.getElementById('btn-diff-apply'),
  btnDiffRevert: document.getElementById('btn-diff-revert'),
  btnDiffAuditCodex: document.getElementById('btn-diff-audit-codex'),
  btnDiffAuditClaude: document.getElementById('btn-diff-audit-claude'),
  playbooksList: document.getElementById('playbooks-list'),
  pbCmd: document.getElementById('pb-cmd'),
  pbLabel: document.getElementById('pb-label'),
  pbMode: document.getElementById('pb-mode'),
  btnAddPlaybook: document.getElementById('btn-add-playbook'),
  btnNewMission: document.getElementById('btn-new-mission'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  updateBanner: document.getElementById('update-banner'),
  updateBannerText: document.getElementById('update-banner-text'),
  btnExportMd: document.getElementById('btn-export-md'),
  btnToggleInspector: document.getElementById('btn-toggle-inspector'),
  btnToggleParticles: document.getElementById('btn-toggle-particles'),
  btnToggleTheme: document.getElementById('btn-toggle-theme'),
  globalSearch: document.getElementById('global-search'),
  searchResults: document.getElementById('search-results'),
  memoryForm: document.getElementById('memory-form'),
  btnSyncNativeMemory: document.getElementById('btn-sync-native-memory'),
  memoryContentInput: document.getElementById('memory-content-input'),
  memoryCategorySelect: document.getElementById('memory-category-select'),
  memoryScopeSelect: document.getElementById('memory-scope-select'),
  memoryList: document.getElementById('memory-list'),
  workspacePathForm: document.getElementById('workspace-path-form'),
  workspacePathInput: document.getElementById('workspace-path-input'),
  workspaceSummary: document.getElementById('workspace-summary'),
  gitModifiedList: document.getElementById('git-modified-list'),
  workspaceFileList: document.getElementById('workspace-file-list'),
  btnHarvest: document.getElementById('btn-harvest'),
  externalSessionFilter: document.getElementById('external-session-filter'),
  watcherStatusText: document.getElementById('watcher-status-text'),
  externalSessionList: document.getElementById('external-session-list'),
  snippetExtensionPath: document.getElementById('snippet-extension-path'),
  snippetClaudeCli: document.getElementById('snippet-claude-cli'),
  snippetMcpJson: document.getElementById('snippet-mcp-json'),
  snippetCodexToml: document.getElementById('snippet-codex-toml'),
  settingsDialog: document.getElementById('settings-dialog'),
  settingsForm: document.getElementById('settings-form'),
  settingsAgentsGrid: document.getElementById('settings-agents-grid'),
  settingRedact: document.getElementById('setting-redact-secrets'),
  settingExportMd: document.getElementById('setting-export-md'),
  settingWorktrees: document.getElementById('setting-worktrees'),
  settingAutoSyncMem: document.getElementById('setting-auto-sync-mem'),
  settingVerifyCmd: document.getElementById('setting-verify-cmd'),
  btnCheckUpdates: document.getElementById('btn-check-updates'),
  btnCopyDiagnostics: document.getElementById('btn-copy-diagnostics'),
  btnBackupDb: document.getElementById('btn-backup-db'),
  settingsVersionLabel: document.getElementById('settings-version-label'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  btnCancelSettings: document.getElementById('btn-cancel-settings'),
  toast: document.getElementById('toast'),
  srStatus: document.getElementById('sr-status'),
  sidebar: document.getElementById('sidebar'),
  sidebarBackdrop: document.getElementById('sidebar-backdrop'),
  btnToggleSidebar: document.getElementById('btn-toggle-sidebar'),
  settingShareNativeMem: document.getElementById('setting-share-native-mem'),
  confirmDialog: document.getElementById('confirm-dialog'),
  confirmTitle: document.getElementById('confirm-title'),
  confirmMessage: document.getElementById('confirm-message'),
  btnConfirmOk: document.getElementById('btn-confirm-ok'),
  btnConfirmCancel: document.getElementById('btn-confirm-cancel'),
};

let toastTimer = null;
function showToast(msg, { error = false } = {}) {
  const isError = error || /\b(?:fail(?:ed|ure)?|error|could not|not accepted|rejected|blocked)\b/i.test(String(msg));
  // An open modal dialog paints above the page and makes everything outside it inert, so the
  // toast moves into the dialog to stay visible and to be read out by screen readers.
  let host = document.body;
  try {
    const modals = document.querySelectorAll('dialog:modal');
    if (modals.length) host = modals[modals.length - 1];
  } catch {
    host = document.body;
  }
  if (el.toast.parentElement !== host) host.appendChild(el.toast);
  el.toast.setAttribute('role', isError ? 'alert' : 'status');
  el.toast.classList.toggle('toast-error', isError);
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  // Errors stay long enough to read; click or tap to dismiss either kind.
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), isError ? 10000 : 3400);
}
el.toast.addEventListener('click', () => {
  clearTimeout(toastTimer);
  el.toast.classList.add('hidden');
});

/** One short spoken update for screen-reader users (the chat itself is not a live region). */
function announce(text) {
  if (!el.srStatus) return;
  el.srStatus.textContent = '';
  setTimeout(() => {
    el.srStatus.textContent = text;
  }, 60);
}

let sessionLost = false;
function handleSessionLost() {
  if (sessionLost) return;
  sessionLost = true;
  // The server no longer recognises this window: reload so it shows the unlock page.
  setTimeout(() => window.location.reload(), 400);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.error === 'auth_required') {
    handleSessionLost();
    throw new Error('This window is no longer signed in to Relay.');
  }
  if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
  return data;
}

/** Ask before anything that cannot be undone. Resolves true only on an explicit confirm. */
function confirmAction({ title, message, confirmLabel = 'Delete', danger = true }) {
  return new Promise((resolve) => {
    const dlg = el.confirmDialog;
    el.confirmTitle.textContent = title;
    el.confirmMessage.textContent = message;
    el.btnConfirmOk.textContent = confirmLabel;
    el.btnConfirmOk.className = danger ? 'btn-danger' : 'btn-primary';
    dlg.returnValue = 'cancel';
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.showModal();
    el.btnConfirmCancel.focus();
  });
}

/** Open a link in the user's browser - https only, never a file: or javascript: URL. */
function openExternalUrl(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== 'https:') return false;
  api('/api/open-url', { method: 'POST', body: JSON.stringify({ url: parsed.href }) }).catch(() => {
    window.open(parsed.href, '_blank', 'noopener,noreferrer');
  });
  return true;
}

/** Re-render a list of controls without dropping keyboard focus from the one in use. */
function repaintKeepingFocus(container, html) {
  const active = document.activeElement;
  let key = null;
  if (active && container.contains(active)) {
    for (const attr of ['pickPerm', 'toggleCap', 'pickThinking', 'pickModel', 'pinMemory', 'deleteMemory', 'deletePlaybook']) {
      if (active.dataset[attr] !== undefined) {
        const name = attr.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
        key = `[data-${name}="${CSS.escape(active.dataset[attr])}"]`;
        break;
      }
    }
  }
  container.innerHTML = html;
  if (key) container.querySelector(key)?.focus();
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

const popovers = () => [
  [el.btnModelMenu, el.modelPopover],
  [el.btnThinkingMenu, el.thinkingPopover],
  [el.btnModeMenu, el.modePopover],
  [el.btnTeamMenu, el.teamPopover],
  [el.btnWebchatMenu, el.webchatPopover],
];

function closeAllPopovers({ restoreFocus = false } = {}) {
  for (const [trigger, popover] of popovers()) {
    if (restoreFocus && trigger?.getAttribute('aria-expanded') === 'true') trigger.focus();
    popover?.classList.add('hidden');
    trigger?.setAttribute('aria-expanded', 'false');
  }
}

function getAgentModels(agentId) {
  const fromApi = state.status?.agents?.[agentId]?.availableModels;
  if (Array.isArray(fromApi) && fromApi.length > 0) return fromApi;
  return FALLBACK_MODELS[agentId] || [];
}

function renderModelPopoverList(filterText = '') {
  if (!el.modelPopoverList) return;
  const agentId = state.selectedAgent;
  const models = getAgentModels(agentId);
  const current = state.selectedModels[agentId] || models[0]?.id || '';
  const q = filterText.trim().toLowerCase();
  const filtered = q
    ? models.filter(
        (m) => m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)
      )
    : models;

  if (!filtered.length) {
    el.modelPopoverList.innerHTML = '<div class="empty-note" style="padding:8px 10px">No matching models</div>';
    return;
  }

  el.modelPopoverList.innerHTML = filtered
    .map((m) => {
      const active = m.id === current;
      const showSub = m.label.toLowerCase() !== m.id.toLowerCase();
      return `
        <button type="button" class="popover-item ${active ? 'active' : ''}" data-pick-model="${escapeHtml(m.id)}" data-agent="${agentId}" aria-pressed="${active}">
          <span class="popover-item-main">
            <span class="popover-item-title">${escapeHtml(m.label)}</span>
            ${showSub ? `<span class="popover-item-sub">${escapeHtml(m.id)}</span>` : ''}
          </span>
          ${active ? CHECK_SVG : ''}
        </button>
      `;
    })
    .join('');
}

function renderThinkingPopoverList() {
  if (!el.thinkingPopoverList) return;
  const agentId = state.selectedAgent;
  const current = state.agentOptions[agentId]?.ultraCode ? 'max' : state.selectedThinking[agentId] || 'high';
  el.thinkingPopoverList.innerHTML = THINKING_OPTIONS.map((opt) => {
    const active = opt.id === current;
    return `
      <button type="button" class="popover-item ${active ? 'active' : ''}" data-pick-thinking="${opt.id}" data-agent="${agentId}" role="menuitemradio" aria-checked="${active}">
        <span class="popover-thinking-row">
          <span class="depth-bars" aria-hidden="true">${renderDepthBarsHtml(opt.level)}</span>
          <span class="popover-item-title">${opt.label}</span>
        </span>
        ${active ? CHECK_SVG : ''}
      </button>
    `;
  }).join('');
}

function renderModePopover() {
  const agentId = state.selectedAgent;
  if (!el.modePermList || !el.modeTogglesList || !state.agentOptions[agentId]) return;
  const opts = state.agentOptions[agentId];

  const permHtml = PERM_OPTIONS.map((p) => {
    const active = (opts.permissionMode || 'default') === p.id;
    return `
      <button type="button" class="popover-item ${active ? 'active' : ''}" data-pick-perm="${p.id}" data-agent="${agentId}" role="menuitemradio" aria-checked="${active}">
        <span class="popover-item-main">
          <span class="popover-item-title">${p.label}</span>
          <span class="popover-item-sub">${p.sub}</span>
        </span>
        ${active ? CHECK_SVG : ''}
      </button>
    `;
  }).join('');
  repaintKeepingFocus(el.modePermList, permHtml);

  const togglesHtml = CAPABILITY_TOGGLES.filter((c) => c.agents.includes(agentId))
    .map((c) => {
      const isOn = Boolean(opts[c.key]);
      return `
        <button type="button" class="popover-item ${isOn ? 'on' : ''}" data-toggle-cap="${c.key}" role="menuitemcheckbox" aria-checked="${isOn}">
          <span class="popover-item-main">
            <span class="popover-item-title">${c.label}</span>
            <span class="popover-item-sub">${c.sub}</span>
          </span>
          <span class="toggle-switch" aria-hidden="true"></span>
        </button>
      `;
    })
    .join('');
  repaintKeepingFocus(el.modeTogglesList, togglesHtml);

  const permMeta = PERM_OPTIONS.find((p) => p.id === (opts.permissionMode || 'default')) || PERM_OPTIONS[1];
  const labelParts = [];
  if (opts.ultraCode) labelParts.push('Ultra');
  if (permMeta.id !== 'default' || !opts.ultraCode) labelParts.push(permMeta.short);
  el.modeTriggerLabel.textContent = labelParts.join(' · ');
  // The trigger's visible text is short ("Bypass"); spell the state out for screen readers.
  el.btnModeMenu.setAttribute(
    'aria-label',
    `Permissions and capabilities: ${permMeta.label}${opts.ultraCode ? ', Ultra on' : ''}`
  );
  el.btnModeMenu.classList.toggle('mode-warn', opts.permissionMode === 'bypass');
  el.btnModeMenu.classList.toggle('mode-ultra', opts.permissionMode !== 'bypass' && Boolean(opts.ultraCode));
}

function renderModelPicker() {
  if (!el.modelPopoverWrap || !el.thinkingPopoverWrap) return;
  if (state.compareMode || state.splitMode || state.selectedAgent === 'auto') {
    el.modelPopoverWrap.classList.add('hidden');
    el.thinkingPopoverWrap.classList.add('hidden');
    el.modePopoverWrap?.classList.add('hidden');
    closeAllPopovers();
    return;
  }
  el.modelPopoverWrap.classList.remove('hidden');
  el.thinkingPopoverWrap.classList.remove('hidden');
  el.modePopoverWrap?.classList.remove('hidden');

  const agentId = state.selectedAgent;
  const models = getAgentModels(agentId);
  const currentId = state.selectedModels[agentId] || models[0]?.id || '';
  const match = models.find((m) => m.id === currentId);

  el.btnModelMenu.dataset.agent = agentId;
  el.modelTriggerLabel.textContent = match ? match.label : currentId;

  const tId = state.selectedThinking[agentId] || 'high';
  const tOpt = THINKING_OPTIONS.find((o) => o.id === tId) || THINKING_OPTIONS[3];
  // UltraCode always thinks as hard as it can, whatever level is picked: show what really runs.
  const ultra = Boolean(state.agentOptions[agentId]?.ultraCode);
  el.thinkingTriggerLabel.textContent = ultra ? 'Max (UltraCode)' : tOpt.short;
  el.thinkingTriggerBars.innerHTML = renderDepthBarsHtml(ultra ? 6 : tOpt.level);

  renderModelPopoverList(el.modelFilterInput?.value || '');
  renderThinkingPopoverList();
  renderModePopover();
}

function updateRoutingUi() {
  document.querySelectorAll('.agent-pill[data-agent]').forEach((btn) => {
    const on = !state.compareMode && !state.consensusMode && btn.dataset.agent === state.selectedAgent;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  el.btnCompare.classList.toggle('active', state.compareMode);
  el.btnCompare.setAttribute('aria-pressed', String(state.compareMode));
  el.btnConsensus?.classList.toggle('active', state.consensusMode);
  el.btnConsensus?.setAttribute('aria-pressed', String(state.consensusMode));
  const teamMode = state.splitMode ? 'Split work' : state.compareMode ? 'Compare' : state.consensusMode ? 'Combine' : '';
  el.teamTriggerLabel.textContent = teamMode || 'Several AIs';
  el.btnTeamMenu.classList.toggle('active', Boolean(teamMode));
  renderModelPicker();
  renderSplitPanel();
  updateSplitHint();

  if (state.splitMode) {
    el.routingHint.textContent = state.split.auto
      ? `Split work: ${splitLeadLabel()} divides the job between the connected agents`
      : 'Split work: each agent gets its own task';
  } else if (state.consensusMode) {
    el.routingHint.textContent = 'Consensus: all 3 draft → synthesized answer';
  } else if (state.compareMode) {
    el.routingHint.textContent = 'Sending in parallel to Claude, Codex & Gemini';
  } else if (state.selectedAgent === 'auto') {
    el.routingHint.textContent = 'Auto-routing to best specialist';
  } else {
    const info = state.status?.agents?.[state.selectedAgent];
    const modeTag = info ? ` (${info.resolvedMode.toUpperCase()})` : '';
    el.routingHint.textContent = `Sending to ${AGENT_META[state.selectedAgent].short}${modeTag}`;
  }
  renderComposerLimitBanner();
}

// --- Split work panel ---

const DEFAULT_PROMPT_PLACEHOLDER = el.promptInput?.getAttribute('placeholder') || '';

function connectedAgentIds() {
  return REAL_AGENTS.filter((id) => state.status?.agents?.[id]?.live);
}

function splitLeadLabel() {
  return state.selectedAgent === 'auto' ? 'one AI' : AGENT_META[state.selectedAgent].short;
}

/** One row per connected agent; with a single subscription, two rows for that one agent. */
function defaultSplitRows() {
  const live = connectedAgentIds();
  const agents = live.length >= 2 ? live : live.length === 1 ? [live[0], live[0]] : REAL_AGENTS;
  return agents.map((agent) => ({ agent, task: '' }));
}

function splitTaskPlaceholder(agent) {
  return agent === 'others' ? 'What should everyone else do?' : `What should ${AGENT_META[agent]?.short || agent} do?`;
}

function growSplitTask(area) {
  area.style.height = 'auto';
  area.style.height = `${Math.min(area.scrollHeight + 2, 120)}px`;
}

/** Says who "Everyone else" turns out to be, so it is never a guess. */
function renderSplitNote() {
  if (!el.splitNote) return;
  const rows = state.split.rows;
  let text = '';
  if (!state.split.auto && rows.some((r) => r.agent === 'others')) {
    const assigned = assignSplitTasks(
      rows.map((r) => ({ target: r.agent, task: r.task })),
      { connected: connectedAgentIds() }
    );
    const named = new Set(rows.filter((r) => r.agent !== 'others').map((r) => r.agent));
    const others = [...new Set(assigned.map((t) => t.agent))].filter((id) => !named.has(id));
    text = others.length
      ? `Everyone else = ${others.map((id) => AGENT_META[id].short).join(', ')}`
      : 'Everyone else: no other agent is connected, so that task also goes to the one that is.';
  }
  el.splitNote.textContent = text;
  el.splitNote.classList.toggle('hidden', !text);
}

function renderSplitRows() {
  const rows = state.split.rows;
  const live = connectedAgentIds();
  el.splitRows.innerHTML = rows
    .map(
      (row, i) => `
      <div class="split-row">
        <select class="split-agent" data-split-agent="${i}" aria-label="Who does task ${i + 1}">
          ${SPLIT_TARGETS.map(
            (t) =>
              `<option value="${t.id}"${t.id === row.agent ? ' selected' : ''}>${escapeHtml(t.label)}${
                t.id !== 'others' && state.status && !live.includes(t.id) ? ' (offline)' : ''
              }</option>`
          ).join('')}
        </select>
        <textarea class="split-task" data-split-task="${i}" rows="1" aria-label="Task ${i + 1}" placeholder="${escapeHtml(
          splitTaskPlaceholder(row.agent)
        )}">${escapeHtml(row.task)}</textarea>
        <button type="button" class="icon-btn split-remove" data-split-remove="${i}" aria-label="Remove task ${i + 1}" title="Remove task"${
          rows.length <= 1 ? ' disabled' : ''
        }>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke-linecap="round"></path></svg>
        </button>
      </div>`
    )
    .join('');
  el.splitRows.querySelectorAll('.split-task').forEach(growSplitTask);
  el.btnSplitAdd.disabled = rows.length >= SPLIT_MAX_TASKS;
  renderSplitNote();
}

function renderSplitPanel() {
  if (!el.splitPanel || !el.btnSplit) return;
  const open = state.splitMode;
  el.splitPanel.classList.toggle('hidden', !open);
  el.btnSplit.classList.toggle('active', open);
  el.btnSplit.setAttribute('aria-pressed', String(open));
  el.btnSplit.setAttribute('aria-expanded', String(open));
  const { auto, summarize, order } = state.split;
  el.promptInput.setAttribute(
    'placeholder',
    !open
      ? DEFAULT_PROMPT_PLACEHOLDER
      : auto
        ? `Describe the whole job. ${splitLeadLabel()} divides it between the connected AIs.`
        : 'Overall goal for everyone (optional)'
  );
  if (!open) return;
  el.splitRows.classList.toggle('hidden', auto);
  el.btnSplitAdd.classList.toggle('hidden', auto);
  el.splitAuto.checked = auto;
  el.splitSummarize.checked = summarize;
  el.splitAutoLabel.textContent = `Let ${splitLeadLabel()} divide the job`;
  el.splitSummarizeLabel.textContent = `Finish with one summary by ${splitLeadLabel()}`;
  el.splitPanel.querySelectorAll('input[name="split-order"]').forEach((radio) => {
    radio.checked = radio.value === order;
  });
  renderSplitNote();
}

function focusSplitTask(index) {
  const areas = [...el.splitRows.querySelectorAll('.split-task')];
  (areas[index] || el.promptInput).focus();
}

function openSplitMode() {
  state.splitMode = true;
  state.compareMode = false;
  state.consensusMode = false;
  // Something already typed as "@claude …" lines moves into the rows instead of being lost.
  const typed = detectSplit(el.promptInput.value);
  if (typed?.tasks.length) {
    state.split.rows = typed.tasks.slice(0, SPLIT_MAX_TASKS).map((t) => ({ agent: t.target, task: t.task }));
    el.promptInput.value = typed.brief;
  } else if (!state.split.rows.length) {
    state.split.rows = defaultSplitRows();
  }
  renderSplitRows();
  updateRoutingUi();
  if (state.split.auto) el.promptInput.focus();
  else focusSplitTask(Math.max(0, state.split.rows.findIndex((r) => !r.task.trim())));
}

function closeSplitMode({ focusPill = false } = {}) {
  state.splitMode = false;
  updateRoutingUi();
  if (focusPill) el.btnSplit.focus();
}

/** Shows, while typing in the normal box, that the message will be split and between whom. */
function updateSplitHint() {
  if (!el.splitHint) return;
  let text = '';
  const typed = state.splitMode ? null : detectSplit(el.promptInput.value);
  const filled = typed ? typed.tasks.filter((t) => t.task) : [];
  if (filled.length) {
    const who = [...new Set(assignSplitTasks(filled, { connected: connectedAgentIds() }).map((t) => AGENT_META[t.agent].short))];
    text = who.length > 1 ? `Split work: ${who.join(', ')} each get their own task.` : `Split work: ${who[0]} gets this task.`;
  } else if (typed?.brief) {
    text = `Split work: ${splitLeadLabel()} will divide this job between the connected AIs.`;
  } else if (typed) {
    text = 'Split work: write "@claude task" and "@codex task" on separate lines, or just describe the job.';
  }
  if (el.splitHint.textContent !== text) el.splitHint.textContent = text;
  el.splitHint.classList.toggle('hidden', !text);
}

async function submitSplit(text) {
  if (state.streaming || !state.activeMissionId) return;
  const { order, summarize, auto } = state.split;
  const tasks = state.split.rows.map((r) => ({ agent: r.agent, task: r.task.trim() })).filter((r) => r.task);
  if (auto && !text.trim()) {
    showToast('Describe the job you want divided.');
    el.promptInput.focus();
    return;
  }
  if (!auto && !tasks.length) {
    showToast('Give at least one AI a task.');
    focusSplitTask(0);
    return;
  }
  const lead = state.selectedAgent === 'auto' ? undefined : state.selectedAgent;
  const backup = { rows: state.split.rows.map((r) => ({ ...r })), text };
  // Clear straight away like a normal send; a send that is refused puts everything back.
  state.split.rows = state.split.rows.map((r) => ({ agent: r.agent, task: '' }));
  state.splitMode = false;
  el.promptInput.value = '';
  renderSplitRows();
  updateRoutingUi();
  const accepted = await sendMessage(text, null, {
    split: auto ? { auto: true, order, summarize, lead } : { tasks, order, summarize, lead },
  });
  if (!accepted) {
    state.split.rows = backup.rows;
    state.splitMode = true;
    el.promptInput.value = backup.text;
    renderSplitRows();
    updateRoutingUi();
  }
}

function renderComposerLimitBanner() {
  if (!el.composerLimitBanner || !state.status?.agents) return;
  const agId = !state.compareMode && !state.consensusMode && state.selectedAgent !== 'auto' ? state.selectedAgent : null;
  const lim = agId ? state.status.agents[agId]?.usageLimit : null;
  if (!lim) {
    el.composerLimitBanner.classList.add('hidden');
    el.composerLimitBanner.innerHTML = '';
    return;
  }
  const alts = ['claude', 'codex', 'gemini'].filter((id) => id !== agId && !state.status.agents[id]?.usageLimit);
  el.composerLimitBanner.innerHTML = `
    <span><strong>${escapeHtml(AGENT_META[agId].short)} usage limit reached</strong>${lim.resetText ? ` · ${escapeHtml(lim.resetText)}` : ''}</span>
    <span class="composer-limit-actions">
      ${alts.map((id) => `<button type="button" class="continue-chip" data-switch-agent="${id}"><span class="dot dot-${id}"></span>Use ${AGENT_META[id].short}</button>`).join('')}
      <button type="button" class="link-btn" data-clear-limit="${agId}" title="Dismiss limit flag">Clear</button>
    </span>
  `;
  el.composerLimitBanner.classList.remove('hidden');
}

function renderStatus() {
  if (!state.status) return;
  const agents = Object.values(state.status.agents);
  for (const a of agents) {
    if (a.model) state.selectedModels[a.id] = a.model;
    if (a.thinking) state.selectedThinking[a.id] = a.thinking;
    if (a.options) state.agentOptions[a.id] = { ...DEFAULT_OPTS, ...a.options };
  }
  el.agentStatusList.innerHTML = agents
    .map((a) => {
      const isLive = a.resolvedMode === 'api' || a.resolvedMode === 'cli' || a.resolvedMode === 'web';
      const hasLimit = Boolean(a.usageLimit?.limited);
      const badgeClass = hasLimit ? 'limit-badge' : isLive ? `live-${a.id}` : '';
      const badgeText = hasLimit ? 'Limit' : MODE_WORDS[a.resolvedMode] || a.resolvedMode;
      const titleText = hasLimit
        ? `${AGENT_META[a.id].short} usage limit: ${a.usageLimit.resetText || a.usageLimit.reason} (click LIMIT to clear)`
        : `${a.model}${a.webBridgeConnected ? ' · Live Browser Tab' : ''}`;
      return `
        <div class="agent-status-row" title="${escapeHtml(titleText)}">
          <div class="agent-status-left">
            <span class="dot dot-${a.id}"></span>
            <span>${escapeHtml(AGENT_META[a.id].short)}</span>
          </div>
          ${
            hasLimit
              ? `<button type="button" class="mode-badge ${badgeClass}" data-clear-limit="${a.id}" aria-label="${escapeHtml(AGENT_META[a.id].short)} usage limit reached. Clear the limit flag">${badgeText}</button>`
              : `<span class="mode-badge ${badgeClass}">${badgeText}</span>`
          }
        </div>
      `;
    })
    .join('');

  // Adaptive composer pills: subtly dim unconnected agents while keeping 1-click access
  document.querySelectorAll('.agent-pill[data-agent]').forEach((btn) => {
    const id = btn.dataset.agent;
    if (id === 'auto') return;
    const rt = state.status.agents?.[id];
    btn.classList.toggle('offline', Boolean(rt && !rt.live));
  });

  const liveAgents = agents.filter((a) => a.live);
  if (el.btnCompare) {
    el.btnCompare.title =
      liveAgents.length === 1
        ? `Single-subscription Compare: 2 variants of ${AGENT_META[liveAgents[0].id].short}`
        : `Side-by-side Compare (${liveAgents.length || 3} agents)`;
  }

  if (state.status.mcp) {
    el.snippetClaudeCli.textContent = state.status.mcp.claudeCodeCommand;
    el.snippetMcpJson.textContent = state.status.mcp.genericMcpJson;
    el.snippetCodexToml.textContent = state.status.mcp.codexConfigToml;
    if (el.snippetExtensionPath && state.status.mcp.extensionPath) {
      el.snippetExtensionPath.textContent = state.status.mcp.extensionPath;
    }
  }
  if (state.status.playbooks) {
    state.playbooks = state.status.playbooks;
  }
  if (state.status.watcher && el.watcherStatusText) {
    const w = state.status.watcher;
    const when = w.lastScanAt ? formatTime(w.lastScanAt) : 'auto';
    el.watcherStatusText.textContent = `${w.total || 0} indexed · ${when}`;
  }
  updateRoutingUi();
}

function renderMissions() {
  if (!state.missions.length) {
    el.missionList.innerHTML = '';
    return;
  }
  el.missionList.innerHTML = state.missions
    .map((m) => {
      const active = m.id === state.activeMissionId ? 'active' : '';
      const dotClass = AGENT_META[m.active_agent]?.dot || 'dot-claude';
      const working = state.runs.has(m.id);
      return `
        <div class="mission-item ${active}${working ? ' working' : ''}${state.unread.has(m.id) ? ' unread' : ''}" role="listitem" data-mission-id="${escapeHtml(m.id)}">
          <button type="button" class="mission-item-main" data-open-mission="${escapeHtml(m.id)}" ${active ? 'aria-current="true"' : ''}>
            <span class="dot ${dotClass}" aria-hidden="true"></span>
            <span class="mission-item-title">${escapeHtml(m.title)}</span>
            ${working ? '<span class="mission-working">Working</span>' : state.unread.has(m.id) ? '<span class="mission-new">New</span>' : ''}
          </button>
          <button type="button" class="mission-delete-btn" data-delete-mission="${escapeHtml(m.id)}" title="Delete thread" aria-label="Delete thread: ${escapeHtml(m.title)}">
            <svg width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
              <path d="M5.5 6h9M8 6V4.5h4V6M7 6v9.5h6V6" stroke-linecap="round" stroke-linejoin="round"></path>
            </svg>
          </button>
        </div>
      `;
    })
    .join('');
}

/** "Task 2/3", "Plan" or "Summary" for a reply that is part of a split. */
function splitBadgeText(meta) {
  if (meta.splitRole === 'plan') return 'Plan';
  if (meta.splitRole === 'summary') return 'Summary';
  if (meta.splitRole !== 'worker') return '';
  return Number.isInteger(meta.splitIndex) && meta.splitTotal ? `Task ${meta.splitIndex + 1}/${meta.splitTotal}` : 'Task';
}

/** The user's side of a split: who was asked to do what. */
function renderSplitRequestHtml(split) {
  const leadName = AGENT_META[split.lead]?.short || 'The lead';
  const how = split.order === 'sequence' ? 'one after another' : 'at the same time';
  const head = split.auto
    ? `Split work · ${escapeHtml(leadName)} divides the job`
    : `Split work · ${how}${split.summarize ? ` · ${escapeHtml(leadName)} sums up` : ''}`;
  const tasks = (Array.isArray(split.tasks) ? split.tasks : [])
    .map(
      (t) => `
      <li>
        <span class="turn-author split-card-who" data-agent="${escapeHtml(t.agent)}">
          <span class="dot ${AGENT_META[t.agent]?.dot || 'dot-user'}" aria-hidden="true"></span>
          <span>${escapeHtml(AGENT_META[t.agent]?.short || t.agent)}</span>
        </span>
        <span class="split-card-what">${escapeHtml(t.task)}</span>
      </li>`
    )
    .join('');
  return `
    <div class="split-card">
      <div class="split-card-head">${head}</div>
      ${split.brief ? `<div class="split-card-brief">${renderMarkdown(split.brief)}</div>` : ''}
      ${tasks ? `<ol class="split-card-tasks">${tasks}</ol>` : ''}
    </div>`;
}

function renderTurnElement(turn) {
  if (turn.role === 'handoff' && turn.metadata?.toChat) {
    const { toChat } = turn.metadata;
    const at = state.turns.indexOf(turn);
    const answered = state.turns.slice(at + 1).some((t) => t.metadata?.sourceChat === toChat);
    const note = document.createElement('div');
    note.className = 'handoff-card sent-to-card';
    note.dataset.waitingChat = toChat;
    note.innerHTML = sentToChatHtml(turn, answered);
    return note;
  }
  if (turn.role === 'handoff') {
    const meta = turn.metadata || {};
    const fromLabel = AGENT_META[meta.fromAgent || turn.agent]?.short || meta.fromAgent || turn.agent;
    const toLabel = AGENT_META[meta.toAgent]?.short || meta.toAgent || 'Next Agent';
    const tokens = meta.approxTokens ? `~${meta.approxTokens} tok` : 'packet';
    const decisions = meta.decisionsCount !== undefined ? `${meta.decisionsCount} decisions` : '';
    const redacted = meta.redactedSecrets ? ` · ${meta.redactedSecrets} scrubbed` : '';
    const details = document.createElement('details');
    details.className = 'handoff-card';
    details.innerHTML = `
      <summary>
        <span class="handoff-route">
          <span class="dot ${AGENT_META[meta.fromAgent || turn.agent]?.dot || 'dot-user'}"></span>
          <span>Handoff: ${escapeHtml(fromLabel)} &rarr; ${escapeHtml(toLabel)}</span>
        </span>
        <span class="handoff-stats">${escapeHtml([tokens, decisions].filter(Boolean).join(' · ') + redacted)}</span>
      </summary>
      <pre class="mono"></pre>
    `;
    // Packets are long and rarely opened, so the text is only made when somebody looks.
    details.addEventListener(
      'toggle',
      () => {
        details.querySelector('pre').textContent = JSON.stringify(meta.packet || { summary: turn.content }, null, 2);
      },
      { once: true }
    );
    return details;
  }

  const block = document.createElement('article');
  block.className = `turn-block ${turn.role === 'user' ? 'user' : 'assistant'}`;
  block.dataset.turnId = turn.id || '';

  const agentInfo = AGENT_META[turn.agent] || { name: turn.agent, short: turn.agent, dot: 'dot-user' };
  const meta = turn.metadata || {};
  const telemetry = [];
  if (turn.model) telemetry.push(escapeHtml(turn.model));
  if (meta.durationMs) telemetry.push(`${(meta.durationMs / 1000).toFixed(1)}s`);
  if (meta.approxOutputTokens) telemetry.push(`~${meta.approxOutputTokens} tok`);
  telemetry.push(formatTime(turn.created_at));

  const consensusBadge = meta.consensusSynthesis
    ? `<span class="consensus-badge">Consensus</span>`
    : '';
  const slotBadge = meta.compareSlotLabel
    ? `<span class="compare-slot-badge">${escapeHtml(meta.compareSlotLabel)}</span>`
    : '';
  const splitBadge =
    turn.role === 'assistant' && splitBadgeText(meta)
      ? `<span class="compare-slot-badge">${escapeHtml(splitBadgeText(meta))}</span>`
      : '';
  const splitTaskLine =
    turn.role === 'assistant' && meta.splitRole === 'worker' && meta.splitTask
      ? `<div class="split-task-line" title="${escapeHtml(meta.splitTask)}"><span class="split-task-label">Task</span><span class="split-task-text">${escapeHtml(meta.splitTask)}</span></div>`
      : '';
  const bodyHtml =
    turn.role === 'user' && meta.split && typeof meta.split === 'object'
      ? renderSplitRequestHtml(meta.split)
      : renderMarkdown(turn.content);
  const verifyBadge = meta.worktreeVerify
    ? `<span class="verify-badge ${meta.worktreeVerify.ok ? 'pass' : 'fail'}" title="${escapeHtml(meta.worktreeVerify.summary || meta.worktreeVerify.command)}">${meta.worktreeVerify.ok ? 'Verified ✓' : 'Failed ✗'}</span>`
    : '';

  const userThumbs =
    turn.role === 'user' && Array.isArray(meta.attachments) && meta.attachments.length
      ? `<div class="turn-thumbs">${meta.attachments
          .map((a) =>
            a.isImage
              ? `<img src="${escapeHtml(a.url)}" alt="${escapeHtml(a.name)}" title="${escapeHtml(a.name)}" />`
              : `<span class="tag">${escapeHtml(a.name)}</span>`
          )
          .join('')}</div>`
      : '';

  // An answer from a web chat can go to any agent, also the one of the same maker.
  const otherAgents = REAL_AGENTS.filter((id) => id !== turn.agent || meta.sourceLabel);
  const diffBtn = meta.worktreePatch
    ? `<button class="continue-chip" data-view-worktree-diff="${escapeHtml(turn.id)}">View Diff</button>`
    : '';
  const failoverRow =
    meta.error && !meta.aborted && Array.isArray(meta.failoverCandidates)
      ? meta.failoverCandidates
          .filter((target) => ['claude', 'codex', 'gemini'].includes(target))
          .map(
            (target) => `
            <button type="button" class="continue-chip failover-chip" data-failover-agent="${target}" data-failover-turn="${escapeHtml(turn.id)}">
              <span class="dot dot-${target}" aria-hidden="true"></span>
              <span>Try ${AGENT_META[target].short} instead</span>
            </button>`
          )
          .join('')
      : '';
  // A sign-in problem gets a direct way to fix it instead of only an error message.
  const signInChip =
    meta.error && meta.needsSignIn
      ? `<button type="button" class="continue-chip signin-chip" data-open-connect="${escapeHtml(turn.agent)}">Fix sign-in</button>`
      : '';

  const forkBtn = turn.id
    ? `<button class="continue-chip" data-fork-turn="${escapeHtml(turn.id)}" title="Start a new thread that keeps everything up to here">Branch</button>`
    : '';

  const continueRow =
    turn.role === 'assistant'
      ? `<div class="turn-actions">
          ${signInChip}
          ${failoverRow}
          ${diffBtn}
          ${otherAgents
            .map(
              (target) => `
              <button class="continue-chip" data-continue-agent="${target}" data-from-agent="${escapeHtml(turn.agent)}">
                <span class="dot dot-${target}"></span>
                <span>Continue with ${AGENT_META[target].short}</span>
              </button>
            `
            )
            .join('')}
          ${forkBtn}
        </div>`
      : '';

  const limitBannerHtml = meta.usageLimit
    ? `<div class="limit-banner">
        <span><strong>Usage limit reached</strong>${meta.usageLimit.resetText ? ` · ${escapeHtml(meta.usageLimit.resetText)}` : ''}</span>
        <span class="mono" style="font-size:10.5px;opacity:0.85">${escapeHtml(AGENT_META[turn.agent]?.short || turn.agent)}</span>
      </div>`
    : '';

  const traceCount = meta.activityTrace?.stepCount || meta.activityTrace?.steps?.length || 0;
  const traceHtml =
    turn.role === 'assistant' && meta.activityTrace?.steps?.length
      ? `<details class="trace-summary">
          <summary>
            <span>${traceCount} ${traceCount === 1 ? 'step' : 'steps'}${meta.activityTrace.subagentCount ? ` · ${meta.activityTrace.subagentCount} ${meta.activityTrace.subagentCount === 1 ? 'subagent' : 'subagents'}` : ''}${meta.durationMs ? ` · ${formatDurationShort(meta.durationMs)}` : ''}</span>
            <span>Process map ▾</span>
          </summary>
          <div class="activity-feed">
            ${meta.activityTrace.steps
              .map(
                (s) => `<div class="activity-feed-row">
                  <span class="activity-feed-time">${formatDurationShort(s.elapsedMs || 0)}</span>
                  <span class="activity-feed-badge ${s.kind === 'subagent' ? 'subagent' : ''}">${escapeHtml(s.toolName || s.kind || 'step')}</span>
                  <span class="activity-feed-text">${escapeHtml(s.label)}</span>
                </div>`
              )
              .join('')}
          </div>
        </details>`
      : '';

  block.innerHTML = `
    <div class="turn-header">
      <div class="turn-author" data-agent="${escapeHtml(turn.agent)}">
        <span class="dot ${agentInfo.dot}"></span>
        <span>${escapeHtml(meta.sourceLabel || agentInfo.short)}</span>
        ${slotBadge}
        ${splitBadge}
        ${verifyBadge}
        ${consensusBadge}
      </div>
      <div class="turn-meta">
        <span>${telemetry.join(' · ')}</span>
      </div>
    </div>
    ${limitBannerHtml}
    ${traceHtml}
    ${splitTaskLine}
    <div class="turn-body">${bodyHtml}${userThumbs}</div>
    ${continueRow}
  `;
  return block;
}

function formatDurationShort(ms) {
  const secs = Math.max(0, Math.floor((ms || 0) / 1000));
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function formatClock(ms) {
  const secs = Math.max(0, Math.floor((ms || 0) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function estimateRemainingLabel(entry, elapsedMs) {
  const baseByDepth = { minimal: 12000, low: 20000, medium: 40000, high: 75000, xhigh: 150000, max: 240000 };
  let expectedMs = baseByDepth[entry.thinking || 'high'] || 60000;
  if (entry.ultraCode) expectedMs = Math.max(expectedMs, 240000);
  if (entry.subagentCount > 0) expectedMs += entry.subagentCount * 45000;
  if (entry.phase === 'writing') {
    return '~10s est.';
  }
  const rem = expectedMs - elapsedMs;
  if (rem <= 8000) return 'wrapping up…';
  return `~${formatDurationShort(rem)} est.`;
}

function buildLiveActivityMapEl(agentId) {
  const wrap = document.createElement('div');
  wrap.className = 'activity-map';
  wrap.innerHTML = `
    <div class="activity-map-head">
      <div class="activity-map-current">
        <span class="activity-dot dot-${escapeHtml(agentId)}"></span>
        <span class="activity-label">Connecting…</span>
      </div>
      <div class="activity-map-stats">
        <span class="stat-elapsed">00:00</span>
        <span class="stat-steps">0 steps</span>
        <span class="stat-subagents hidden"></span>
        <span class="stat-eta"></span>
      </div>
    </div>
    <div class="activity-phases">
      <div class="activity-phase-step done" data-phase="context"><div class="activity-phase-bar"></div><span class="activity-phase-name">Context</span></div>
      <div class="activity-phase-step active" data-phase="research"><div class="activity-phase-bar"></div><span class="activity-phase-name">Research &amp; Tools</span></div>
      <div class="activity-phase-step" data-phase="reasoning"><div class="activity-phase-bar"></div><span class="activity-phase-name">Reasoning</span></div>
      <div class="activity-phase-step" data-phase="writing"><div class="activity-phase-bar"></div><span class="activity-phase-name">Writing</span></div>
    </div>
    <div class="activity-thinking-line hidden"></div>
    <div class="activity-feed hidden"></div>
  `;
  return wrap;
}

function updatePhaseRail(mapEl, phase) {
  const order = ['context', 'research', 'reasoning', 'writing'];
  const idx = Math.max(1, order.indexOf(phase || 'research'));
  mapEl.querySelectorAll('.activity-phase-step').forEach((stepEl) => {
    const pIdx = order.indexOf(stepEl.dataset.phase);
    stepEl.classList.toggle('done', pIdx < idx);
    stepEl.classList.toggle('active', pIdx === idx);
  });
}

function renderLiveAgentsBar(liveStreams) {
  if (!el.liveAgentsBar) return;
  if (!liveStreams || liveStreams.size === 0) {
    el.liveAgentsBar.classList.add('hidden');
    el.liveAgentsBar.innerHTML = '';
    return;
  }
  const now = Date.now();
  el.liveAgentsBar.innerHTML = [...liveStreams.values()]
    .map((entry) => {
      const elapsed = now - entry.startedAt;
      const eta = estimateRemainingLabel(entry, elapsed);
      const sub = entry.subagentCount ? ` · ${entry.subagentCount} sub` : '';
      return `
        <div class="live-agent-chip">
          <span class="activity-dot dot-${escapeHtml(entry.agent)}"></span>
          <strong>${escapeHtml(AGENT_META[entry.agent]?.short || entry.agent)}</strong>
          <span class="live-chip-action">${escapeHtml(entry.currentLabel || 'Working…')}</span>
          <span class="live-chip-stats">${entry.stepCount} steps${sub} · ${formatClock(elapsed)} · ${eta}</span>
        </div>
      `;
    })
    .join('');
  el.liveAgentsBar.classList.remove('hidden');
}

function clearOrbitalWelcome() {
  el.chatStream.querySelector('.orbital-welcome')?.remove();
  starfield.setMode('ambient');
}

/** The action under a side-by-side group: pick the best of a compare, or combine a split. */
function groupFooterHtml(groupId) {
  const isSplit = state.turns.some((t) => t.metadata?.splitGroupId === groupId);
  if (!isSplit) {
    return `<button type="button" class="continue-chip" data-synth-compare="${escapeHtml(groupId)}">Synthesize Best of All</button>`;
  }
  const summed = state.turns.some((t) => t.metadata?.splitGroupId === groupId && t.metadata?.splitRole === 'summary');
  return summed
    ? ''
    : `<button type="button" class="continue-chip" data-split-combine="${escapeHtml(groupId)}">Combine results</button>`;
}

/** A group that was built live (while streaming) gets its action row once the run is over. */
function ensureGroupFooters() {
  el.chatStream.querySelectorAll('.compare-group-wrap').forEach((wrap) => {
    if (wrap.querySelector('.compare-group-footer')) return;
    if (wrap.querySelectorAll('.compare-grid > .turn-block').length < 2) return;
    const html = groupFooterHtml(wrap.dataset.compareGroup);
    if (!html) return;
    const footer = document.createElement('div');
    footer.className = 'compare-group-footer';
    footer.innerHTML = html;
    wrap.appendChild(footer);
  });
}

function renderTurns() {
  el.chatStream.innerHTML = '';
  if (!state.turns.length) {
    starfield.setMode('ring');
    el.chatStream.innerHTML = `
      <div class="orbital-welcome">
        <h1>What needs doing?</h1>
        <div class="orbital-quick-links">
          <button type="button" class="orbital-link" data-quick="split"><strong>Split a job</strong><span>Each AI gets its own part</span></button>
          <button type="button" class="orbital-link" data-quick="chain"><strong>Pass it along</strong><span>One AI after another</span></button>
          <button type="button" class="orbital-link" data-quick="import"><strong>Bring in a chat</strong><span>Continue one from another app</span></button>
        </div>
      </div>
    `;
    return;
  }
  starfield.setMode('ambient');
  const frag = document.createDocumentFragment();
  for (let i = 0; i < state.turns.length; i += 1) {
    const t = state.turns[i];
    const cmpId = t.role === 'assistant' ? t.metadata?.compareGroupId : null;
    if (cmpId) {
      const group = [t];
      while (
        i + 1 < state.turns.length &&
        state.turns[i + 1].role === 'assistant' &&
        state.turns[i + 1].metadata?.compareGroupId === cmpId
      ) {
        i += 1;
        group.push(state.turns[i]);
      }
      if (group.length > 1) {
        const wrap = document.createElement('div');
        wrap.className = 'compare-group-wrap';
        wrap.dataset.compareGroup = cmpId;
        const grid = document.createElement('div');
        grid.className = 'compare-grid';
        for (const gt of group) grid.appendChild(renderTurnElement(gt));
        wrap.appendChild(grid);
        const footerHtml = groupFooterHtml(cmpId);
        if (footerHtml) {
          const footer = document.createElement('div');
          footer.className = 'compare-group-footer';
          footer.innerHTML = footerHtml;
          wrap.appendChild(footer);
        }
        frag.appendChild(wrap);
        continue;
      }
    }
    frag.appendChild(renderTurnElement(t));
  }
  el.chatStream.appendChild(frag);
  el.chatStream.scrollTop = el.chatStream.scrollHeight;
}

function renderMemories() {
  if (!state.memories.length) {
    el.memoryList.innerHTML = '<div class="empty-note">None</div>';
    return;
  }
  const html = state.memories
    .map(
      (m) => `
      <div class="memory-item" data-memory-id="${m.id}" role="group" aria-label="Memory: ${escapeHtml(String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 60))}">
        <div class="memory-item-head">
          <div>
            <span class="tag ${m.category === 'rejected' ? 'tag-rejected' : ''}">${escapeHtml(m.category === 'rejected' ? 'dead end' : m.category)}</span>
            <span class="tag">${escapeHtml(m.scope)}</span>
            <span>${escapeHtml(m.source_agent)}</span>
          </div>
          <div class="mini-actions">
            <button type="button" class="link-btn ${m.pinned ? 'active' : ''}" data-pin-memory="${m.id}" data-pinned="${m.pinned ? '1' : '0'}" aria-pressed="${m.pinned ? 'true' : 'false'}">${m.pinned ? 'Pinned' : 'Pin'}</button>
            <button type="button" class="link-btn danger" data-delete-memory="${m.id}">Remove</button>
          </div>
        </div>
        <div class="memory-content">${escapeHtml(m.content)}</div>
      </div>
    `
    )
    .join('');
  // Keep keyboard focus on the Pin / Remove control that was just used.
  repaintKeepingFocus(el.memoryList, html);
}

function renderAttachedFiles() {
  const hasAny = state.attachedFiles.length > 0 || state.uploadedAttachments.length > 0;
  if (!hasAny) {
    el.attachedFilesBar.classList.add('hidden');
    el.attachedFilesBar.innerHTML = '';
    return;
  }
  el.attachedFilesBar.classList.remove('hidden');
  const wsChips = state.attachedFiles.map(
    (f) => `
      <span class="file-chip mono">
        <span>${escapeHtml(f)}</span>
        <button type="button" data-remove-file="${escapeHtml(f)}" aria-label="Remove">&times;</button>
      </span>
    `
  );
  const uploadChips = state.uploadedAttachments.map(
    (u) => `
      <span class="thumb-chip">
        ${u.isImage ? `<img src="${escapeHtml(u.url)}" alt="" />` : ''}
        <span>${escapeHtml(u.name)}</span>
        <button type="button" data-remove-upload="${escapeHtml(u.id)}" aria-label="Remove">&times;</button>
      </span>
    `
  );
  el.attachedFilesBar.innerHTML = [...uploadChips, ...wsChips].join('');
}

function renderWorkspace() {
  const ws = state.workspaceInfo;
  if (!ws || !ws.exists) {
    el.headerWorkspacePill.textContent = '';
    el.headerBranchPill.classList.add('hidden');
    el.workspaceSummary.textContent = '';
    el.gitModifiedList.innerHTML = '<div class="empty-note">—</div>';
    el.workspaceFileList.innerHTML = '';
    return;
  }

  const folderName = ws.workspacePath.split(/[\\/]/).filter(Boolean).pop() || ws.workspacePath;
  el.headerWorkspacePill.textContent = folderName;
  el.headerWorkspacePill.title = ws.workspacePath;
  if (ws.isGitRepo && ws.branch) {
    el.headerBranchPill.textContent = ws.branch;
    el.headerBranchPill.classList.remove('hidden');
  } else {
    el.headerBranchPill.classList.add('hidden');
  }

  el.workspaceSummary.textContent = ws.isGitRepo
    ? `${ws.branch} · ${ws.modifiedFiles.length} modified`
    : `${ws.recentFiles.length} files`;

  el.gitModifiedList.innerHTML = ws.modifiedFiles.length
    ? ws.modifiedFiles
        .map(
          (f) => `
        <div class="file-row">
          <span class="file-row-path mono"><span class="git-badge">${escapeHtml(f.status)}</span>${escapeHtml(f.path)}</span>
          <span class="mini-actions">
            <button class="link-btn" data-open-diff="${escapeHtml(f.path)}">Diff</button>
            <button class="link-btn" data-attach-file="${escapeHtml(f.path)}">+</button>
          </span>
        </div>
      `
        )
        .join('')
    : '<div class="empty-note">Clean</div>';

  el.workspaceFileList.innerHTML = ws.recentFiles.length
    ? ws.recentFiles
        .slice(0, 35)
        .map(
          (f) => `
        <div class="file-row">
          <span class="file-row-path mono" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span>
          <button class="link-btn" data-attach-file="${escapeHtml(f.path)}">+</button>
        </div>
      `
        )
        .join('')
    : '<div class="empty-note">—</div>';
}

function renderExternalSessions() {
  const filterQ = (el.externalSessionFilter?.value || '').trim().toLowerCase();
  const list = filterQ
    ? state.externalSessions.filter(
        (s) =>
          String(s.title || '').toLowerCase().includes(filterQ) ||
          String(s.source_platform || '').toLowerCase().includes(filterQ) ||
          String(s.snippet || '').toLowerCase().includes(filterQ)
      )
    : state.externalSessions;

  if (!list.length) {
    el.externalSessionList.innerHTML = `<div class="empty-note">${filterQ ? 'No chat matches.' : 'No chats found yet. Scan looks through Claude, Codex, Antigravity and Gemini on this computer.'}</div>`;
    return;
  }
  el.externalSessionList.innerHTML = list
    .slice(0, 20)
    .map(
      (s) => `
      <div class="session-item">
        <div class="session-item-head">
          <span class="tag">${escapeHtml(s.source_platform)}</span>
          <span class="mini-actions">
            <button class="link-btn" data-pull-session="${s.id}" title="Put this chat into the open thread">Add</button>
            <button class="link-btn" data-continue-session="${s.id}" title="Add it and let the selected AI carry on">Continue</button>
            <button class="link-btn" data-fanout-session="${s.id}" title="Add it and let every connected AI answer side by side">Compare</button>
          </span>
        </div>
        <div class="memory-content">${escapeHtml(s.title)}</div>
      </div>
    `
    )
    .join('');
}

async function loadWorkspace(wsPath) {
  if (!wsPath) {
    state.workspaceInfo = null;
    renderWorkspace();
    return;
  }
  const missionId = state.activeMissionId;
  const info = await api(`/api/workspace?path=${encodeURIComponent(wsPath)}`).catch(() => null);
  if (state.activeMissionId !== missionId) return; // another chat was opened meanwhile
  state.workspaceInfo = info;
  renderWorkspace();
}

let missionLoads = 0;
async function loadMission(missionId) {
  const load = ++missionLoads;
  const data = await api(`/api/missions/${encodeURIComponent(missionId)}`);
  if (load !== missionLoads) return; // a chat opened after this one wins
  leaveRun();
  state.unread.delete(missionId);
  state.activeMissionId = data.mission.id;
  state.activeMission = data.mission;
  state.turns = data.turns || [];
  state.memories = data.memories || [];
  state.attachedFiles = [];

  el.missionTitleInput.value = data.mission.title;
  el.workspacePathInput.value = data.mission.workspace_path || '';

  renderMissions();
  renderTurns();
  renderMemories();
  renderAttachedFiles();
  if (data.running) rejoinRun(missionId);
  loadWorkspace(data.mission.workspace_path); // reads git: the chat does not wait for it
}

async function refreshAll() {
  const [statusData, missionsData, extData] = await Promise.all([
    api('/api/status'),
    api('/api/missions'),
    api('/api/external-sessions'),
  ]);
  state.status = statusData;
  state.missions = missionsData.missions || [];
  state.externalSessions = extData.sessions || [];
  renderStatus();
  renderExternalSessions();

  if (!state.activeMissionId && state.missions.length) {
    await loadMission(state.missions[0].id);
  } else if (state.activeMissionId) {
    renderMissions();
  }
}

/**
 * Sends one message and follows the reply stream. Resolves to true once the server accepted
 * the message, false when it was refused or never sent.
 */
/** Draws the events of one run into the open chat. */
function createRunView() {
  let finished = false;
  const hasTurn = (id) => Boolean(id) && state.turns.some((t) => t.id === id);
  const liveStreams = new Map();
  // Keep following the reply only while the reader is already at the bottom.
  const nearBottom = () => el.chatStream.scrollHeight - el.chatStream.scrollTop - el.chatStream.clientHeight < 140;
  const followIf = (stick) => {
    if (stick) el.chatStream.scrollTop = el.chatStream.scrollHeight;
  };
  // Streamed text is painted at most once per frame instead of once per chunk.
  const dirtyStreams = new Set();
  let paintQueued = false;
  const flushStreams = () => {
    paintQueued = false;
    const stick = nearBottom();
    for (const entry of dirtyStreams) entry.bodyEl.innerHTML = renderMarkdown(entry.text);
    dirtyStreams.clear();
    followIf(stick);
  };
  const liveTickTimer = setInterval(() => {
    if (document.hidden) return;
    const now = Date.now();
    for (const entry of liveStreams.values()) {
      const elapsed = now - entry.startedAt;
      if (entry.statElapsedEl) entry.statElapsedEl.textContent = formatClock(elapsed);
      if (entry.statEtaEl) entry.statEtaEl.textContent = estimateRemainingLabel(entry, elapsed);
    }
    renderLiveAgentsBar(liveStreams);
  }, 1000);

  const handle = (eventName, payload) => {
    if (eventName === 'user_turn' || eventName === 'handoff') {
      if (hasTurn(payload.id)) return;
      clearOrbitalWelcome();
      if (eventName === 'handoff') {
        starfield.triggerPulse();
      }
      state.turns.push(payload);
      el.chatStream.appendChild(renderTurnElement(payload));
      el.chatStream.scrollTop = el.chatStream.scrollHeight;
    } else if (eventName === 'mission_title') {
      const known = state.missions.find((m) => m.id === payload.id);
      if (known) known.title = payload.title;
      if (state.activeMissionId === payload.id && document.activeElement !== el.missionTitleInput) {
        state.activeMission.title = payload.title;
        el.missionTitleInput.value = payload.title;
      }
      renderMissions();
    } else if (eventName === 'agent_start') {
      announce(`${AGENT_META[payload.agent]?.short || payload.agent} is working.`);
      clearOrbitalWelcome();
      const placeholder = {
        id: payload.streamId,
        role: 'assistant',
        agent: payload.agent,
        mode: 'streaming',
        content: '',
        created_at: new Date().toISOString(),
        metadata: {
          sourceLabel: payload.label || null,
          compareGroupId: payload.compareGroupId || null,
          compareSlotLabel: payload.compareSlotLabel || null,
          splitGroupId: payload.splitGroupId || null,
          splitRole: payload.splitRole || null,
          splitTask: payload.splitTask || null,
          splitIndex: Number.isInteger(payload.splitIndex) ? payload.splitIndex : null,
          splitTotal: payload.splitTotal || null,
        },
      };
      const node = renderTurnElement(placeholder);
      const bodyEl = node.querySelector('.turn-body');
      const activityMapEl = buildLiveActivityMapEl(payload.agent);
      bodyEl.parentNode.insertBefore(activityMapEl, bodyEl);
      bodyEl.classList.add('streaming-cursor');
      if (payload.compareGroupId) {
        let wrap = el.chatStream.querySelector(
          `.compare-group-wrap[data-compare-group="${CSS.escape(String(payload.compareGroupId))}"]`
        );
        if (!wrap) {
          wrap = document.createElement('div');
          wrap.className = 'compare-group-wrap';
          wrap.dataset.compareGroup = payload.compareGroupId;
          const grid = document.createElement('div');
          grid.className = 'compare-grid';
          wrap.appendChild(grid);
          el.chatStream.appendChild(wrap);
        }
        wrap.querySelector('.compare-grid').appendChild(node);
      } else {
        el.chatStream.appendChild(node);
      }
      liveStreams.set(payload.streamId, {
        node,
        bodyEl,
        agent: payload.agent,
        thinking: payload.thinking || 'high',
        ultraCode: Boolean(payload.ultraCode),
        startedAt: payload.startedAt || Date.now(),
        stepCount: 0,
        subagentCount: 0,
        phase: 'research',
        currentLabel: 'Starting…',
        activityMapEl,
        activityLabelEl: activityMapEl.querySelector('.activity-label'),
        statElapsedEl: activityMapEl.querySelector('.stat-elapsed'),
        statStepsEl: activityMapEl.querySelector('.stat-steps'),
        statSubagentsEl: activityMapEl.querySelector('.stat-subagents'),
        statEtaEl: activityMapEl.querySelector('.stat-eta'),
        thinkingLineEl: activityMapEl.querySelector('.activity-thinking-line'),
        feedEl: activityMapEl.querySelector('.activity-feed'),
        text: '',
      });
      renderLiveAgentsBar(liveStreams);
      el.chatStream.scrollTop = el.chatStream.scrollHeight;
    } else if (eventName === 'activity') {
      const stickActivity = nearBottom();
      const entry = liveStreams.get(payload.streamId);
      if (entry && payload.label) {
        if (payload.phase) {
          entry.phase = payload.phase;
          updatePhaseRail(entry.activityMapEl, payload.phase);
        }
        if (typeof payload.stepCount === 'number') {
          entry.stepCount = payload.stepCount;
          entry.statStepsEl.textContent = `${payload.stepCount} step${payload.stepCount === 1 ? '' : 's'}`;
        }
        if (typeof payload.subagentCount === 'number' && payload.subagentCount > 0) {
          entry.subagentCount = payload.subagentCount;
          entry.statSubagentsEl.textContent = `${payload.subagentCount} subagent${payload.subagentCount === 1 ? '' : 's'}`;
          entry.statSubagentsEl.classList.remove('hidden');
        }
        if (payload.kind === 'thinking') {
          entry.thinkingLineEl.textContent = payload.label;
          entry.thinkingLineEl.classList.remove('hidden');
        } else {
          entry.currentLabel = payload.label;
          entry.activityLabelEl.textContent = payload.label;
          if (!payload.ephemeral) {
            entry.feedEl.classList.remove('hidden');
            const row = document.createElement('div');
            row.className = 'activity-feed-row';
            row.innerHTML = `
              <span class="activity-feed-time">${formatClock(payload.elapsedMs || Date.now() - entry.startedAt)}</span>
              <span class="activity-feed-badge ${payload.kind === 'subagent' ? 'subagent' : ''}">${escapeHtml(payload.toolName || payload.kind || 'step')}</span>
              <span class="activity-feed-text">${escapeHtml(payload.label)}</span>
            `;
            entry.feedEl.appendChild(row);
            while (entry.feedEl.children.length > 35) entry.feedEl.firstElementChild?.remove();
            entry.feedEl.scrollTop = entry.feedEl.scrollHeight;
          }
        }
        renderLiveAgentsBar(liveStreams);
        followIf(stickActivity);
      }
    } else if (eventName === 'usage_limit') {
      if (state.status?.agents?.[payload.agent]) {
        state.status.agents[payload.agent].usageLimit = payload.usageLimit;
        renderStatus();
      }
      showToast(`${AGENT_META[payload.agent]?.short || payload.agent} usage limit reached (${payload.usageLimit?.resetText || 'try another agent'})`);
    } else if (eventName === 'chunk') {
      const entry = liveStreams.get(payload.streamId);
      if (entry) {
        if (entry.phase !== 'writing') {
          entry.phase = 'writing';
          entry.currentLabel = 'Writing response…';
          entry.activityLabelEl.textContent = 'Writing response…';
          updatePhaseRail(entry.activityMapEl, 'writing');
          renderLiveAgentsBar(liveStreams);
        }
        entry.text += payload.delta;
        dirtyStreams.add(entry);
        if (!paintQueued) {
          paintQueued = true;
          // A long reply is laid out as a whole each time, so it is painted less often.
          if (entry.text.length < 6000) requestAnimationFrame(flushStreams);
          else setTimeout(flushStreams, 120);
        }
      }
    } else if (eventName === 'agent_done' || eventName === 'agent_error') {
      const entry = liveStreams.get(payload.streamId);
      liveStreams.delete(payload.streamId);
      if (entry) dirtyStreams.delete(entry);
      renderLiveAgentsBar(liveStreams);
      const agentLabel = AGENT_META[payload.agent || payload.turn?.agent]?.short || 'The agent';
      announce(
        eventName === 'agent_done'
          ? `${agentLabel} finished replying.`
          : payload.needsSignIn
            ? `${agentLabel} needs you to sign in again.`
            : `${agentLabel} stopped with an error.`
      );
      const stickDone = nearBottom();
      const finalTurn = payload.turn;
      if (finalTurn && hasTurn(finalTurn.id)) {
        entry?.node.remove();
      } else if (finalTurn) {
        state.turns.push(finalTurn);
        const finalNode = renderTurnElement(finalTurn);
        if (entry) entry.node.replaceWith(finalNode);
        else el.chatStream.appendChild(finalNode);
      }
      if (payload.extractedMemories?.length) {
        state.memories.unshift(...payload.extractedMemories);
        renderMemories();
        showToast(`Saved ${payload.extractedMemories.length} shared memory item(s)`);
      }
      followIf(stickDone);
    } else if (eventName === 'done') {
      ensureGroupFooters();
      finished = true;
      api('/api/missions')
        .then((d) => {
          state.missions = d.missions || [];
          renderMissions();
        })
        .catch(() => {});
    } else if (eventName === 'error') {
      showToast(`Error: ${payload.error}`, { error: true });
    }
  };

  return {
    handle,
    isFinished: () => finished,
    close() {
      dirtyStreams.clear();
      clearInterval(liveTickTimer);
      liveStreams.clear();
      renderLiveAgentsBar(liveStreams);
    },
  };
}

function appendTurn(turn) {
  clearOrbitalWelcome();
  state.turns.push(turn);
  // An answer settles the note that asked for it, so that note loses its buttons.
  if (turn.metadata?.sourceChat) {
    for (const node of el.chatStream.querySelectorAll(`[data-waiting-chat="${turn.metadata.sourceChat}"] .sent-to-actions`)) node.remove();
  }
  el.chatStream.appendChild(renderTurnElement(turn));
  el.chatStream.scrollTop = el.chatStream.scrollHeight;
}

/** Reads a run's event stream until it ends, or until the user opens another chat. */
async function followRun(run, res) {
  const view = createRunView();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (state.run !== run) return;
      buffer += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() || '';
      for (const block of blocks) {
        let eventName = 'message';
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        try {
          view.handle(eventName, JSON.parse(dataLine));
        } catch (err) {
          console.error('Relay: could not show an event', eventName, err); // the rest still matters
        }
      }
      if (done) break;
    }
  } finally {
    view.close();
  }
  // The stream broke off (Relay restarted, computer slept): show what was saved, or rejoin.
  if (!view.isFinished() && state.run === run) {
    leaveRun();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    if (state.activeMissionId === run.missionId && !state.run) await loadMission(run.missionId);
  }
}

function beginRun(missionId) {
  const run = { missionId, viewer: new AbortController() };
  state.run = run;
  state.streaming = true;
  state.runs.set(missionId, { missionId });
  el.btnSend.disabled = true;
  el.btnStop.disabled = false;
  el.btnStop.classList.remove('hidden');
  renderMissions();
  return run;
}

/** Stops watching. The agents keep working; the chat list shows it. */
function leaveRun() {
  const run = state.run;
  if (!run) return;
  state.run = null;
  state.streaming = false;
  run.viewer.abort();
  el.btnSend.disabled = false;
  el.btnStop.classList.add('hidden');
  watchBackgroundRuns();
}

function endRun(run) {
  if (state.run !== run) return;
  state.runs.delete(run.missionId);
  leaveRun();
  renderMissions();
}

/** Joins a run that is already going: after a reload, or when switching back to its chat. */
async function rejoinRun(missionId) {
  const run = beginRun(missionId);
  try {
    const res = await fetch(`/api/missions/${encodeURIComponent(missionId)}/run`, { signal: run.viewer.signal });
    if (state.run !== run) return;
    if ((res.headers.get('content-type') || '').includes('event-stream')) {
      await followRun(run, res);
      endRun(run);
    } else {
      endRun(run);
      if (state.activeMissionId === missionId) await loadMission(missionId); // it ended just now
    }
  } catch (err) {
    if (err.name !== 'AbortError') showToast(`Error: ${err.message}`, { error: true });
    endRun(run);
  }
}

const sendTo = initSendTo({
  api,
  state,
  openExternalUrl,
  showToast,
  addTurn: appendTurn,
  rejoinRun: (id) => rejoinRun(id),
  onSent: () => {
    el.promptInput.value = '';
  },
});

let runPollTimer = null;
/** Keeps the "working" marks in the chat list right, and says when another chat is done. */
async function watchBackgroundRuns() {
  clearTimeout(runPollTimer);
  try {
    const { runs = [] } = await api('/api/runs');
    const now = new Map(runs.map((r) => [r.missionId, r]));
    let changed = now.size !== state.runs.size;
    for (const id of state.runs.keys()) {
      if (now.has(id) || state.run?.missionId === id) continue;
      changed = true;
      if (id === state.activeMissionId) continue;
      const mission = state.missions.find((m) => m.id === id);
      if (!mission) continue;
      state.unread.add(id);
      showToast(`Finished: ${mission.title}`);
      announce(`Finished: ${mission.title}`);
    }
    if (state.run && !now.has(state.run.missionId)) now.set(state.run.missionId, state.run);
    state.runs = now;
    if (changed) renderMissions();
  } catch {
    // Relay is restarting: try again below
  }
  runPollTimer = setTimeout(watchBackgroundRuns, state.runs.size > (state.run ? 1 : 0) ? 3000 : 15000);
}

async function sendMessage(rawPrompt, overrideAgents = null, extraBody = {}) {
  if (!state.activeMissionId || state.streaming) return false;
  const prompt = rawPrompt.trim();
  // Tasks from the Split panel can stand on their own: the typed text is only the shared goal.
  const panelSplit = extraBody.split && typeof extraBody.split === 'object' ? extraBody.split : null;
  if (!prompt && !panelSplit) return false;
  // Text Relay sends by itself (retry, continue, combine) goes to one agent exactly as written,
  // even if a line in it happens to start with an agent name.
  const splitField = panelSplit || (overrideAgents && !extraBody.allowTypedSplit ? false : undefined);
  let accepted = false;

  const liveIds = Object.values(state.status?.agents || {})
    .filter((a) => a.live)
    .map((a) => a.id);
  const isCompareReq = Boolean(!panelSplit && (extraBody.compare || (state.compareMode && !overrideAgents)));
  const agents =
    overrideAgents ||
    (isCompareReq ? (liveIds.length ? liveIds : ['claude', 'codex', 'gemini']) : [state.selectedAgent]);

  const missionId = state.activeMissionId;
  const run = beginRun(missionId);
  try {
    const res = await fetch(`/api/missions/${encodeURIComponent(missionId)}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: run.viewer.signal,
      body: JSON.stringify({
        prompt,
        agents,
        compare: isCompareReq,
        consensus: state.consensusMode && !overrideAgents && !extraBody.compare && !panelSplit,
        ...(splitField !== undefined ? { split: splitField } : {}),
        models: state.selectedModels,
        thinking: state.selectedThinking,
        options: state.agentOptions,
        attachedFiles: state.attachedFiles,
        attachments: state.uploadedAttachments,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      if (res.status === 401 && errData.error === 'auth_required') handleSessionLost();
      if (res.status === 409) {
        // Started from another window: show that work instead of an error alone.
        setTimeout(() => state.activeMissionId === missionId && !state.run && loadMission(missionId), 0);
      }
      throw new Error(errData.error || errData.message || `HTTP ${res.status}`);
    }
    accepted = true;
    state.uploadedAttachments = [];
    renderAttachedFiles();
    await followRun(run, res);
  } catch (err) {
    if (err.name !== 'AbortError') showToast(`Error: ${err.message}`, { error: true });
  } finally {
    endRun(run);
  }
  return accepted;
}

function openSettingsModal() {
  if (!state.status) return;
  const cfg = state.status.config;
  const runtime = state.status.agents;
  el.settingRedact.checked = Boolean(cfg.redactSecrets);
  el.settingExportMd.checked = Boolean(cfg.exportMarkdownHandoffs);
  if (el.settingWorktrees) el.settingWorktrees.checked = cfg.useGitWorktreesOnCompare !== false;
  if (el.settingAutoSyncMem) el.settingAutoSyncMem.checked = Boolean(cfg.autoSyncNativeMemory);
  if (el.settingVerifyCmd) el.settingVerifyCmd.value = cfg.compareVerifyCommand || '';
  if (el.settingShareNativeMem) el.settingShareNativeMem.checked = cfg.shareNativeMemories === true;
  if (el.settingsVersionLabel) el.settingsVersionLabel.textContent = `v${state.status.version || ''}`;

  el.settingsAgentsGrid.innerHTML = ['claude', 'codex', 'gemini']
    .map((id) => {
      const a = cfg.agents[id];
      const rt = runtime[id];
      const cliNote = rt.cliAvailable ? 'CLI ready' : 'No CLI';
      const keyNote = a.hasApiKey ? a.apiKeyMasked : 'No key';
      const presets = (rt.availableModels || [])
        .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`)
        .join('');
      return `
        <div class="settings-agent-row" data-settings-agent="${id}">
          <div class="settings-agent-head">
            <div class="agent-status-left">
              <span class="dot dot-${id}"></span>
              <span>${escapeHtml(AGENT_META[id].short)}</span>
            </div>
            <span class="meta-line mono">${escapeHtml(cliNote)} · ${escapeHtml(keyNote)}</span>
          </div>
          <div class="settings-fields">
            <div class="settings-field">
              <label for="set-${id}-mode">Mode</label>
              <select id="set-${id}-mode" name="${id}_mode">
                <option value="auto" ${a.mode === 'auto' ? 'selected' : ''}>Auto</option>
                <option value="cli" ${a.mode === 'cli' ? 'selected' : ''}>CLI</option>
                <option value="api" ${a.mode === 'api' ? 'selected' : ''}>API</option>
                <option value="web" ${a.mode === 'web' ? 'selected' : ''}>Web</option>
                <option value="sim" ${a.mode === 'sim' ? 'selected' : ''}>Sim</option>
              </select>
            </div>
            <div class="settings-field">
              <label for="set-${id}-model">Model</label>
              <input id="set-${id}-model" name="${id}_model" list="models-${id}" type="text" value="${escapeHtml(a.model)}" />
              <datalist id="models-${id}">${presets}</datalist>
            </div>
            <div class="settings-field">
              <label for="set-${id}-thinking">Thinking</label>
              <select id="set-${id}-thinking" name="${id}_thinking">
                <option value="minimal" ${(a.thinking || 'high') === 'minimal' ? 'selected' : ''}>Min</option>
                <option value="low" ${(a.thinking || 'high') === 'low' ? 'selected' : ''}>Low</option>
                <option value="medium" ${(a.thinking || 'high') === 'medium' ? 'selected' : ''}>Med</option>
                <option value="high" ${(a.thinking || 'high') === 'high' ? 'selected' : ''}>High</option>
                <option value="xhigh" ${(a.thinking || 'high') === 'xhigh' ? 'selected' : ''}>XHigh</option>
                <option value="max" ${(a.thinking || 'high') === 'max' ? 'selected' : ''}>Max</option>
              </select>
            </div>
            <div class="settings-field">
              <span class="settings-field-label"><label for="set-${id}-key">API Key</label>${a.hasApiKey ? `<button type="button" class="link-btn danger" data-clear-key="${id}" aria-label="Clear saved ${escapeHtml(AGENT_META[id].short)} API key">Clear</button>` : ''}</span>
              <input id="set-${id}-key" name="${id}_apiKey" type="password" placeholder="${a.hasApiKey ? 'Saved (CLI preferred in Auto)' : 'Optional'}" autocomplete="off" />
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  renderSettingsPlaybooks();
  el.settingsDialog.showModal();
}

// --- Event Listeners ---

document.querySelectorAll('.agent-pill[data-agent]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.compareMode = false;
    state.consensusMode = false;
    state.selectedAgent = btn.dataset.agent;
    updateRoutingUi();
    el.promptInput.focus();
  });
});

el.btnCompare.addEventListener('click', () => {
  state.compareMode = !state.compareMode;
  if (state.compareMode) {
    state.consensusMode = false;
    state.splitMode = false;
  }
  updateRoutingUi();
});

// --- Split work panel events ---

el.btnSplit?.addEventListener('click', () => {
  if (state.splitMode) {
    closeSplitMode();
    el.promptInput.focus();
  } else {
    openSplitMode();
  }
});

el.btnSplitClose?.addEventListener('click', () => closeSplitMode({ focusPill: true }));

el.btnSplitAdd?.addEventListener('click', () => {
  const rows = state.split.rows;
  if (rows.length >= SPLIT_MAX_TASKS) return;
  const used = new Set(rows.map((r) => r.agent));
  const live = connectedAgentIds();
  // Next free agent, connected ones first; when everyone has a task, another for the last one.
  const next = [...live, ...REAL_AGENTS].find((id) => !used.has(id)) || rows[rows.length - 1]?.agent || 'claude';
  rows.push({ agent: next, task: '' });
  renderSplitRows();
  focusSplitTask(rows.length - 1);
});

el.splitRows?.addEventListener('input', (e) => {
  const area = e.target.closest('[data-split-task]');
  if (!area) return;
  const row = state.split.rows[Number(area.dataset.splitTask)];
  if (!row) return;
  row.task = area.value;
  growSplitTask(area);
});

el.splitRows?.addEventListener('change', (e) => {
  const select = e.target.closest('[data-split-agent]');
  if (!select) return;
  const index = Number(select.dataset.splitAgent);
  const row = state.split.rows[index];
  if (!row) return;
  row.agent = select.value;
  el.splitRows
    .querySelector(`[data-split-task="${index}"]`)
    ?.setAttribute('placeholder', splitTaskPlaceholder(row.agent));
  renderSplitNote();
});

el.splitRows?.addEventListener('click', (e) => {
  const remove = e.target.closest('[data-split-remove]');
  if (!remove || state.split.rows.length <= 1) return;
  const index = Number(remove.dataset.splitRemove);
  state.split.rows.splice(index, 1);
  renderSplitRows();
  focusSplitTask(Math.min(index, state.split.rows.length - 1));
});

el.splitRows?.addEventListener('keydown', (e) => {
  const area = e.target.closest('[data-split-task]');
  if (!area || e.key !== 'Enter' || e.shiftKey || isComposingKey(e)) return;
  e.preventDefault();
  // Enter walks down the tasks and then into the goal box, so a half-filled split is never
  // sent by accident. Ctrl/Cmd+Enter sends from anywhere.
  if (e.ctrlKey || e.metaKey) el.chatForm.requestSubmit();
  else focusSplitTask(Number(area.dataset.splitTask) + 1);
});

el.splitPanel?.addEventListener('change', (e) => {
  if (e.target.name === 'split-order') {
    state.split.order = e.target.value === 'sequence' ? 'sequence' : 'parallel';
  } else if (e.target === el.splitSummarize) {
    state.split.summarize = el.splitSummarize.checked;
  } else if (e.target === el.splitAuto) {
    state.split.auto = el.splitAuto.checked;
    // When one AI divides the job, a closing summary is the natural way to get one answer back.
    if (state.split.auto) state.split.summarize = true;
    updateRoutingUi();
    if (state.split.auto) el.promptInput.focus();
  }
});

el.splitPanel?.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  closeSplitMode({ focusPill: true });
});

async function applySelectedModel(chosenModel) {
  const agentId = state.selectedAgent;
  if (!agentId || agentId === 'auto' || !chosenModel) return;
  state.selectedModels[agentId] = chosenModel;
  renderModelPicker();
  closeAllPopovers({ restoreFocus: true });
  try {
    const updated = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ agents: { [agentId]: { model: chosenModel } } }),
    });
    state.status = { ...state.status, agents: updated.agents, config: updated.config };
    renderStatus();
    showToast(`${AGENT_META[agentId].short} · ${chosenModel}`);
  } catch (err) {
    showToast(`Model update failed: ${err.message}`);
  }
}

async function applySelectedThinking(depth) {
  const agentId = state.selectedAgent;
  if (!agentId || agentId === 'auto' || !depth) return;
  state.selectedThinking[agentId] = depth;
  // UltraCode overrides every level, so choosing a level means switching it off.
  const ultraOff = Boolean(state.agentOptions[agentId]?.ultraCode) && depth !== 'max';
  if (ultraOff) state.agentOptions[agentId] = { ...state.agentOptions[agentId], ultraCode: false };
  renderModelPicker();
  closeAllPopovers({ restoreFocus: true });
  try {
    const updated = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ agents: { [agentId]: { thinking: depth, ...(ultraOff ? { options: state.agentOptions[agentId] } : {}) } } }),
    });
    state.status = { ...state.status, agents: updated.agents, config: updated.config };
    renderStatus();
    showToast(`${AGENT_META[agentId].short} · ${depth}${ultraOff ? ' · UltraCode turned off' : ''}`);
  } catch (err) {
    showToast(`Thinking update failed: ${err.message}`);
  }
}

el.btnModelMenu?.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = !el.modelPopover.classList.contains('hidden');
  closeAllPopovers();
  if (!isOpen) {
    if (el.modelFilterInput) el.modelFilterInput.value = '';
    renderModelPopoverList('');
    el.modelPopover.classList.remove('hidden');
    el.btnModelMenu.setAttribute('aria-expanded', 'true');
    setTimeout(() => el.modelFilterInput?.focus(), 20);
  }
});

el.btnThinkingMenu?.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = !el.thinkingPopover.classList.contains('hidden');
  closeAllPopovers();
  if (!isOpen) {
    renderThinkingPopoverList();
    el.thinkingPopover.classList.remove('hidden');
    el.btnThinkingMenu.setAttribute('aria-expanded', 'true');
    (el.thinkingPopover.querySelector('.popover-item.active') || el.thinkingPopover.querySelector('.popover-item'))?.focus();
  }
});

el.modelFilterInput?.addEventListener('input', () => {
  renderModelPopoverList(el.modelFilterInput.value);
});

el.modelPopoverList?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-model]');
  if (btn) applySelectedModel(btn.dataset.pickModel);
});

el.btnApplyCustomModel?.addEventListener('click', () => {
  const val = el.customModelInput?.value.trim();
  if (!val) return;
  el.customModelInput.value = '';
  applySelectedModel(val);
});

el.customModelInput?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !isComposingKey(e)) {
    e.preventDefault();
    el.btnApplyCustomModel?.click();
  }
});

el.thinkingPopoverList?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-thinking]');
  if (btn) applySelectedThinking(btn.dataset.pickThinking);
});

async function saveAgentOptionsPatch(patch) {
  const agentId = state.selectedAgent;
  if (!agentId || agentId === 'auto') return;
  state.agentOptions[agentId] = { ...(state.agentOptions[agentId] || DEFAULT_OPTS), ...patch };
  renderModePopover();
  try {
    const updated = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ agents: { [agentId]: { options: state.agentOptions[agentId] } } }),
    });
    state.status = { ...state.status, agents: updated.agents, config: updated.config };
    renderStatus();
  } catch (err) {
    showToast(`Update failed: ${err.message}`);
  }
}

/** Opens a plain menu under its button; the same button closes it again. */
function bindMenu(trigger, popover, beforeOpen) {
  trigger.addEventListener('click', () => {
    const isOpen = !popover.classList.contains('hidden');
    closeAllPopovers();
    if (isOpen) return;
    beforeOpen?.();
    popover.classList.remove('hidden');
    trigger.setAttribute('aria-expanded', 'true');
    popover.querySelector('.popover-item')?.focus();
  });
}
bindMenu(el.btnTeamMenu, el.teamPopover);
bindMenu(el.btnWebchatMenu, el.webchatPopover, () => {
  sendTo.renderList();
  api('/api/status') // which tabs are connected changes on its own
    .then((status) => {
      state.status = status;
      if (!el.webchatPopover.classList.contains('hidden') && !el.webchatPopover.contains(document.activeElement)) sendTo.renderList();
    })
    .catch(() => {});
});
el.teamPopover.addEventListener('click', (e) => {
  if (e.target.closest('.popover-item')) closeAllPopovers();
});
el.webchatPopover.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-send-to]');
  if (!btn) return;
  closeAllPopovers();
  sendTo.show(btn.dataset.sendTo, { request: el.promptInput.value.trim() });
});

el.btnModeMenu?.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = !el.modePopover.classList.contains('hidden');
  closeAllPopovers();
  if (!isOpen) {
    renderModePopover();
    el.modePopover.classList.remove('hidden');
    el.btnModeMenu.setAttribute('aria-expanded', 'true');
    (el.modePopover.querySelector('.popover-item.active') || el.modePopover.querySelector('.popover-item'))?.focus();
  }
});

el.modePermList?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-perm]');
  if (!btn) return;
  saveAgentOptionsPatch({ permissionMode: btn.dataset.pickPerm });
});

el.modeTogglesList?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-toggle-cap]');
  if (!btn) return;
  const key = btn.dataset.toggleCap;
  const cur = Boolean(state.agentOptions[state.selectedAgent]?.[key]);
  saveAgentOptionsPatch({ [key]: !cur });
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.popover-anchor')) {
    closeAllPopovers();
  }
});

document.addEventListener('keydown', (e) => {
  const openPopover = popovers()
    .map(([, p]) => p)
    .find((p) => p && !p.classList.contains('hidden'));
  if (!openPopover) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeAllPopovers({ restoreFocus: true });
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
  const items = [...openPopover.querySelectorAll('.popover-item')];
  if (!items.length) return;
  const idx = items.indexOf(document.activeElement);
  // Inside the model filter box, Home and End keep their text-editing meaning.
  if (idx === -1 && (e.key === 'Home' || e.key === 'End') && document.activeElement?.tagName === 'INPUT') return;
  e.preventDefault();
  let next = 0;
  if (e.key === 'End') next = items.length - 1;
  else if (e.key === 'ArrowDown') next = idx === -1 ? 0 : (idx + 1) % items.length;
  else if (e.key === 'ArrowUp') next = idx <= 0 ? items.length - 1 : idx - 1;
  items[next].focus();
});

// Tabbing out of an open picker closes it instead of leaving it floating over the page.
document.querySelectorAll('.popover-anchor').forEach((anchor) => {
  anchor.addEventListener('focusout', (e) => {
    if (e.relatedTarget instanceof Node && !anchor.contains(e.relatedTarget)) closeAllPopovers();
  });
});
el.modePermList?.setAttribute('role', 'group');
el.modePermList?.setAttribute('aria-label', 'Permissions');
el.modeTogglesList?.setAttribute('role', 'group');
el.modeTogglesList?.setAttribute('aria-label', 'Capabilities');

el.btnChain.addEventListener('click', () => {
  const current = el.promptInput.value.trim();
  if (!current.startsWith('/chain')) {
    el.promptInput.value = `/chain @gemini -> @claude -> @codex ${current}`;
  }
  el.promptInput.focus();
});

el.chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = el.promptInput.value;
  if (state.splitMode) {
    await submitSplit(text);
    return;
  }
  if (!text.trim()) return;
  el.promptInput.value = '';
  updateSplitHint();
  await sendMessage(text);
});

el.promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !isComposingKey(e)) {
    e.preventDefault();
    el.chatForm.requestSubmit();
  }
});

el.btnStop.addEventListener('click', async () => {
  const missionId = state.run?.missionId;
  if (!missionId) return;
  el.btnStop.disabled = true; // the run ends by itself once the agents are stopped
  try {
    await api(`/api/missions/${encodeURIComponent(missionId)}/run/stop`, { method: 'POST', body: '{}' });
    announce('Stopped.');
  } catch (err) {
    el.btnStop.disabled = false;
    showToast(`Could not stop: ${err.message}`, { error: true });
  }
});

el.chatStream.addEventListener('click', async (e) => {
  const quick = e.target.closest('[data-quick]')?.dataset.quick;
  if (quick === 'split') return openSplitMode();
  if (quick === 'chain') return el.btnChain.click();
  if (quick === 'import') {
    setInspectorOpen(true);
    selectInspectorTab(document.getElementById('tabbtn-sync'), { focus: true });
    return;
  }
  const connectBtn = e.target.closest('[data-open-connect]');
  if (connectBtn) {
    setup.openConnect();
    return;
  }
  const patchBtn = e.target.closest('[data-apply-patch]');
  if (patchBtn) {
    const okToApply = await confirmAction({
      title: 'Apply this patch to your workspace?',
      message: 'The agent\'s changes are written into the files of this thread\'s workspace folder.',
      confirmLabel: 'Apply patch',
      danger: false,
    });
    if (!okToApply) return;
    try {
      await api('/api/workspace/apply-patch', {
        method: 'POST',
        body: JSON.stringify({ turnId: patchBtn.dataset.applyPatch }),
      });
      await loadWorkspace(state.activeMission?.workspace_path);
      showToast('Applied isolated worktree patch to workspace');
    } catch (err) {
      showToast(`Patch failed: ${err.message}`);
    }
    return;
  }
  const chatBtn = e.target.closest('[data-paste-reply], [data-send-again]');
  if (chatBtn) {
    const { pasteReply, sendAgain } = chatBtn.dataset;
    const request = chatBtn.closest('.sent-to-card').querySelector('.sent-to-request').textContent;
    sendTo.show(pasteReply || sendAgain, pasteReply ? { reply: true } : { request });
    return;
  }
  const btn = e.target.closest('[data-continue-agent]');
  if (!btn) return;
  const target = btn.dataset.continueAgent;
  const from = btn.dataset.fromAgent;
  state.compareMode = false;
  state.selectedAgent = target;
  updateRoutingUi();
  await sendMessage(`Pick up directly where ${from} left off, review their output, and carry out the next step.`, [
    target,
  ]);
});

el.btnToggleParticles.addEventListener('click', () => {
  const paused = starfield.togglePause();
  el.btnToggleParticles.setAttribute('aria-pressed', String(!paused));
  el.btnToggleParticles.setAttribute('aria-label', paused ? 'Turn background motion on' : 'Turn background motion off');
  showToast(paused ? 'Background motion paused' : 'Background motion on');
});

const applyTheme = (theme) => {
  document.documentElement.setAttribute('data-theme', theme);
  starfield.setTheme(theme);
  el.btnToggleTheme.setAttribute('aria-label', theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#fafaf8' : '#0c0d10');
};

el.btnToggleTheme.addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  applyTheme(next);
  localStorage.setItem('relay-theme-v2', next);
});

// First launch follows the system theme; after that the user's own choice wins.
const savedTheme =
  localStorage.getItem('relay-theme-v2') ||
  (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
applyTheme(savedTheme);
// Background motion starts paused when the system asks for reduced motion.
el.btnToggleParticles.setAttribute('aria-pressed', String(!starfield.isPaused()));
el.btnToggleParticles.setAttribute(
  'aria-label',
  starfield.isPaused() ? 'Turn background motion on' : 'Turn background motion off'
);

el.btnNewMission.addEventListener('click', async () => {
  if (state.activeMission && !state.turns.length && !state.run) {
    el.promptInput.focus(); // this thread is still empty: use it
    return;
  }
  const data = await api('/api/missions', {
    method: 'POST',
    body: JSON.stringify({
      title: 'New thread', // named after its first request
      workspacePath: state.activeMission?.workspace_path || state.status?.config?.defaultWorkspace || '',
      activeAgent: state.selectedAgent,
    }),
  });
  state.missions.unshift(data.mission);
  await loadMission(data.mission.id);
  el.promptInput.focus();
});

el.missionList.addEventListener('click', async (e) => {
  const delBtn = e.target.closest('[data-delete-mission]');
  if (delBtn) {
    e.stopPropagation();
    const id = delBtn.dataset.deleteMission;
    const doomed = state.missions.find((m) => m.id === id);
    const okToDelete = await confirmAction({
      title: 'Delete this thread?',
      message: `"${doomed?.title || 'This thread'}" and its messages and thread memories will be deleted from Relay. This cannot be undone.`,
      confirmLabel: 'Delete thread',
    });
    if (!okToDelete) return;
    await api(`/api/missions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.missions = state.missions.filter((m) => m.id !== id);
    if (state.activeMissionId === id) {
      state.activeMissionId = null;
      if (state.missions.length) await loadMission(state.missions[0].id);
      else {
        state.turns = [];
        state.memories = [];
        renderMissions();
        renderTurns();
        renderMemories();
      }
    } else {
      renderMissions();
    }
    showToast('Thread deleted');
    return;
  }

  const row = e.target.closest('[data-mission-id]');
  if (row) {
    await loadMission(row.dataset.missionId);
    setSidebarOpen(false);
    // Rendering replaced the button that was clicked: keep keyboard focus on the same thread.
    el.missionList.querySelector('.mission-item.active [data-open-mission]')?.focus({ preventScroll: true });
  }
});

// Small windows (or high zoom) hide the sidebar; this button brings it back as an overlay.
function setSidebarOpen(open) {
  if (!el.sidebar || !el.btnToggleSidebar) return;
  el.shell.classList.toggle('sidebar-open', open);
  el.sidebarBackdrop?.classList.toggle('hidden', !open);
  el.btnToggleSidebar.setAttribute('aria-expanded', String(open));
  el.btnToggleSidebar.setAttribute('aria-label', open ? 'Hide threads and settings' : 'Show threads and settings');
}
el.btnToggleSidebar?.addEventListener('click', () => {
  const open = !el.shell.classList.contains('sidebar-open');
  setSidebarOpen(open);
  if (open) el.btnNewMission?.focus();
});
el.sidebarBackdrop?.addEventListener('click', () => setSidebarOpen(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && el.shell.classList.contains('sidebar-open')) {
    setSidebarOpen(false);
    el.btnToggleSidebar?.focus();
  }
});

el.missionTitleInput.addEventListener('change', async () => {
  if (!state.activeMissionId) return;
  const title = el.missionTitleInput.value.trim() || 'Untitled Mission';
  await api(`/api/missions/${encodeURIComponent(state.activeMissionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  });
  const item = state.missions.find((m) => m.id === state.activeMissionId);
  if (item) item.title = title;
  renderMissions();
});

// Inspector Tabs
const tabButtons = [...document.querySelectorAll('.tab-btn')];
function selectInspectorTab(tab, { focus = false } = {}) {
  tabButtons.forEach((t) => {
    const on = t === tab;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll('.inspector-panel').forEach((p) => p.classList.remove('active'));
  document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
  if (focus) tab.focus();
}
tabButtons.forEach((tab, index) => {
  tab.addEventListener('click', () => selectInspectorTab(tab));
  tab.addEventListener('keydown', (e) => {
    let next = null;
    if (e.key === 'ArrowRight') next = tabButtons[(index + 1) % tabButtons.length];
    else if (e.key === 'ArrowLeft') next = tabButtons[(index - 1 + tabButtons.length) % tabButtons.length];
    else if (e.key === 'Home') next = tabButtons[0];
    else if (e.key === 'End') next = tabButtons[tabButtons.length - 1];
    if (!next) return;
    e.preventDefault();
    selectInspectorTab(next, { focus: true });
  });
});

// Up to 1100px wide (or at high zoom) the inspector lies on top of the chat, so it starts closed there.
const inspectorOverlayQuery = window.matchMedia('(max-width: 1100px)');
function setInspectorOpen(open) {
  el.shell.classList.toggle('inspector-collapsed', !open);
  el.btnToggleInspector.setAttribute('aria-expanded', String(open));
  el.btnToggleInspector.setAttribute('aria-label', open ? 'Hide the memory, files and chats panel' : 'Show the memory, files and chats panel');
  requestAnimationFrame(() => starfield.recenter?.());
}
setInspectorOpen(!inspectorOverlayQuery.matches);
inspectorOverlayQuery.addEventListener('change', (e) => setInspectorOpen(!e.matches));
el.btnToggleInspector.addEventListener('click', () => {
  setInspectorOpen(el.shell.classList.contains('inspector-collapsed'));
});
document.addEventListener('keydown', (e) => {
  // Escape closes the overlay inspector when the focus is inside it.
  if (e.key !== 'Escape' || !inspectorOverlayQuery.matches) return;
  if (el.shell.classList.contains('inspector-collapsed')) return;
  if (!document.activeElement?.closest?.('.inspector')) return;
  setInspectorOpen(false);
  el.btnToggleInspector.focus();
});

// Memory actions
el.memoryForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const content = el.memoryContentInput.value.trim();
  if (!content) return;
  const scope = el.memoryScopeSelect.value;
  const category = el.memoryCategorySelect.value;
  const { memory } = await api('/api/memories', {
    method: 'POST',
    body: JSON.stringify({
      content,
      scope,
      category,
      missionId: scope === 'mission' ? state.activeMissionId : null,
      pinned: category === 'decision',
    }),
  });
  el.memoryContentInput.value = '';
  state.memories.unshift(memory);
  renderMemories();
  showToast('Shared memory saved');
});

el.memoryList.addEventListener('click', async (e) => {
  const pinBtn = e.target.closest('[data-pin-memory]');
  if (pinBtn) {
    const id = pinBtn.dataset.pinMemory;
    const pinned = pinBtn.dataset.pinned !== '1';
    const { memory } = await api(`/api/memories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ pinned }),
    });
    const idx = state.memories.findIndex((m) => m.id === id);
    if (idx !== -1) state.memories[idx] = memory;
    renderMemories();
    return;
  }
  const delBtn = e.target.closest('[data-delete-memory]');
  if (delBtn) {
    const id = delBtn.dataset.deleteMemory;
    const okToDelete = await confirmAction({
      title: 'Remove this memory?',
      message: 'It is deleted from Relay and left out of future handoffs. This cannot be undone.',
      confirmLabel: 'Remove memory',
    });
    if (!okToDelete) return;
    const index = [...el.memoryList.querySelectorAll('[data-delete-memory]')].findIndex((b) => b.dataset.deleteMemory === id);
    await api(`/api/memories/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.memories = state.memories.filter((m) => m.id !== id);
    renderMemories();
    // The row is gone: move focus to the next memory, or back to the note field.
    const rest = [...el.memoryList.querySelectorAll('[data-delete-memory]')];
    (rest[Math.min(Math.max(index, 0), rest.length - 1)] || el.memoryContentInput)?.focus();
    showToast('Memory removed');
  }
});

// Workspace & File Attachments
el.workspacePathForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeMissionId) return;
  const { mission } = await api(`/api/missions/${encodeURIComponent(state.activeMissionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ workspacePath: el.workspacePathInput.value.trim() }),
  });
  state.activeMission.workspace_path = mission.workspace_path;
  await loadWorkspace(mission.workspace_path);
  showToast('Workspace linked');
});

document.getElementById('tab-files').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-attach-file]');
  if (!btn) return;
  const rel = btn.dataset.attachFile;
  if (!state.attachedFiles.includes(rel)) {
    state.attachedFiles.push(rel);
    renderAttachedFiles();
    showToast(`Attached ${rel}`);
  }
});

el.attachedFilesBar.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove-file]');
  if (!btn) return;
  state.attachedFiles = state.attachedFiles.filter((f) => f !== btn.dataset.removeFile);
  renderAttachedFiles();
});

// External Session Harvest & Pull
el.btnHarvest.addEventListener('click', async () => {
  el.btnHarvest.disabled = true;
  el.btnHarvest.textContent = 'Scanning...';
  try {
    const res = await api('/api/external-sessions/harvest', { method: 'POST' });
    state.externalSessions = res.sessions || [];
    renderExternalSessions();
    showToast(`Indexed ${res.total} local external session(s)`);
  } catch (err) {
    showToast(`Scan failed: ${err.message}`);
  } finally {
    el.btnHarvest.disabled = false;
    el.btnHarvest.textContent = 'Scan';
  }
});

el.externalSessionFilter?.addEventListener('input', () => renderExternalSessions());

  el.externalSessionList.addEventListener('click', async (e) => {
  const fanBtn = e.target.closest('[data-fanout-session]');
  if (fanBtn && state.activeMissionId) {
    try {
      const { turn } = await api(`/api/external-sessions/${encodeURIComponent(fanBtn.dataset.fanoutSession)}/pull`, {
        method: 'POST',
        body: JSON.stringify({ missionId: state.activeMissionId }),
      });
      clearOrbitalWelcome();
      state.turns.push(turn);
      el.chatStream.appendChild(renderTurnElement(turn));
      el.chatStream.scrollTop = el.chatStream.scrollHeight;
      showToast('Fanning out across connected agents...');
      await sendMessage(
        'Continue from the imported session context above and deliver the strongest next step.',
        null,
        { compare: true }
      );
    } catch (err) {
      showToast(`Fan-out failed: ${err.message}`);
    }
    return;
  }

  const contBtn = e.target.closest('[data-continue-session]');
  if (contBtn && state.activeMissionId) {
    try {
      const { turn } = await api(`/api/external-sessions/${encodeURIComponent(contBtn.dataset.continueSession)}/pull`, {
        method: 'POST',
        body: JSON.stringify({ missionId: state.activeMissionId }),
      });
      clearOrbitalWelcome();
      state.turns.push(turn);
      el.chatStream.appendChild(renderTurnElement(turn));
      el.chatStream.scrollTop = el.chatStream.scrollHeight;
      showToast(`Continuing with ${AGENT_META[state.selectedAgent]?.short || state.selectedAgent}...`);
      await sendMessage('Continue directly from the imported session context above and carry out the next step.');
    } catch (err) {
      showToast(`Continue failed: ${err.message}`);
    }
    return;
  }

  const btn = e.target.closest('[data-pull-session]');
  if (!btn || !state.activeMissionId) return;
  try {
    const { turn } = await api(`/api/external-sessions/${encodeURIComponent(btn.dataset.pullSession)}/pull`, {
      method: 'POST',
      body: JSON.stringify({ missionId: state.activeMissionId }),
    });
    clearOrbitalWelcome();
    state.turns.push(turn);
    el.chatStream.appendChild(renderTurnElement(turn));
    el.chatStream.scrollTop = el.chatStream.scrollHeight;
    showToast('Pulled external session into current thread');
  } catch (err) {
    showToast(`Pull failed: ${err.message}`);
  }
});

// Copy snippet buttons
document.querySelectorAll('.copy-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const target = document.getElementById(btn.dataset.copyTarget);
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target.textContent);
      showToast('Copied to clipboard');
    } catch {
      getSelection().selectAllChildren(target);
      showToast(`Copying was blocked. The text is selected: press ${COPY_KEYS}.`, { error: true });
    }
  });
});

// Global cross-agent search
let searchTimer = null;
el.globalSearch.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = el.globalSearch.value.trim();
  if (!q) {
    el.searchResults.classList.add('hidden');
    return;
  }
  searchTimer = setTimeout(async () => {
    const res = await api(`/api/search?q=${encodeURIComponent(q)}`);
    const hits = [
      ...(res.turns || []).map((t) => ({
        kind: 'chat',
        missionId: t.mission_id,
        meta: `${t.agent} · ${t.mission_title}`,
        text: t.snippet || t.content,
      })),
      ...(res.memories || []).map((m) => ({
        kind: 'memory',
        missionId: m.mission_id,
        meta: `memory/${m.category} · ${m.source_agent}`,
        text: m.content,
      })),
    ];
    if (!hits.length) {
      el.searchResults.innerHTML = '<div class="empty-note">No matching chats or memories.</div>';
    } else {
      el.searchResults.innerHTML = hits
        .slice(0, 10)
        .map(
          (h) => `
          <button class="search-hit" data-jump-mission="${h.missionId || ''}">
            <span class="search-hit-meta">${escapeHtml(h.meta)}</span>
            <span class="search-hit-text">${escapeHtml(h.text)}</span>
          </button>
        `
        )
        .join('');
    }
    el.searchResults.classList.remove('hidden');
  }, 180);
});

el.searchResults.addEventListener('click', async (e) => {
  const hit = e.target.closest('[data-jump-mission]');
  if (!hit) return;
  const missionId = hit.dataset.jumpMission;
  el.searchResults.classList.add('hidden');
  el.globalSearch.value = '';
  if (missionId) await loadMission(missionId);
});

// Settings modal
el.btnOpenSettings.addEventListener('click', openSettingsModal);
el.btnCloseSettings.addEventListener('click', () => el.settingsDialog.close());
el.btnCancelSettings.addEventListener('click', () => el.settingsDialog.close());

el.settingsAgentsGrid?.addEventListener('click', async (e) => {
  const clearBtn = e.target.closest('[data-clear-key]');
  if (!clearBtn) return;
  const id = clearBtn.dataset.clearKey;
  try {
    const updated = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ agents: { [id]: { clearApiKey: true } } }),
    });
    state.status = { ...state.status, agents: updated.agents, config: updated.config };
    renderStatus();
    openSettingsModal();
    showToast(`Cleared saved ${AGENT_META[id].short} API key (using CLI)`);
  } catch (err) {
    showToast(`Clear failed: ${err.message}`);
  }
});

el.settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(el.settingsForm);
  const agentsPatch = {};
  for (const id of ['claude', 'codex', 'gemini']) {
    agentsPatch[id] = {
      mode: fd.get(`${id}_mode`),
      model: fd.get(`${id}_model`),
      thinking: fd.get(`${id}_thinking`) || 'high',
    };
    const keyVal = String(fd.get(`${id}_apiKey`) || '').trim();
    if (keyVal) agentsPatch[id].apiKey = keyVal;
  }
  const updated = await api('/api/config', {
    method: 'PUT',
    body: JSON.stringify({
      redactSecrets: el.settingRedact.checked,
      exportMarkdownHandoffs: el.settingExportMd.checked,
      useGitWorktreesOnCompare: el.settingWorktrees ? el.settingWorktrees.checked : true,
      autoSyncNativeMemory: el.settingAutoSyncMem ? el.settingAutoSyncMem.checked : false,
      compareVerifyCommand: el.settingVerifyCmd ? el.settingVerifyCmd.value.trim() : '',
      shareNativeMemories: el.settingShareNativeMem ? el.settingShareNativeMem.checked : false,
      agents: agentsPatch,
    }),
  });
  state.status = { ...state.status, agents: updated.agents, config: updated.config };
  renderStatus();
  el.settingsDialog.close();
  showToast('Agent settings saved');
});

// Handoff Packet Preview Modal
// --- Visual Diff Viewer ---
function renderDiffLines(diffText) {
  if (!diffText || !diffText.trim()) {
    return '<div class="empty-note" style="padding:12px">No diff changes.</div>';
  }
  return diffText
    .split(/\r?\n/)
    .map((line) => {
      let cls = 'diff-line';
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) cls += ' hunk';
      else if (line.startsWith('+')) cls += ' add';
      else if (line.startsWith('-')) cls += ' del';
      return `<div class="${cls}">${escapeHtml(line)}</div>`;
    })
    .join('');
}

function openDiffViewer({ title, diffText, turnId = null, workspaceFile = null }) {
  state.diffContext = { title, diffText, turnId, workspaceFile };
  el.diffDialogTitle.textContent = title || 'Diff';
  el.diffViewerBody.innerHTML = renderDiffLines(diffText);
  el.btnDiffApply.classList.toggle('hidden', !turnId);
  el.btnDiffRevert.classList.toggle('hidden', !workspaceFile);
  el.diffDialog.showModal();
}

// --- Uploads (Drop / Paste / Picker) ---
async function uploadFiles(fileList) {
  for (const file of Array.from(fileList || []).slice(0, 6)) {
    const b64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    try {
      const { attachment } = await api('/api/uploads', {
        method: 'POST',
        body: JSON.stringify({
          name: file.name || `paste-${Date.now()}.png`,
          mimeType: file.type,
          dataBase64: b64,
        }),
      });
      state.uploadedAttachments.push(attachment);
      renderAttachedFiles();
      showToast(`Attached ${attachment.name}`);
    } catch (err) {
      showToast(`Upload failed: ${err.message}`);
    }
  }
}

// --- Slash Playbook Palette ---
function renderSlashPalette(query = '') {
  if (!el.slashPopover) return;
  const q = query.toLowerCase();
  const matches = (state.playbooks || []).filter(
    (p) => p.command.includes(q) || p.label.toLowerCase().includes(q)
  );
  if (!matches.length) {
    el.slashPopover.classList.add('hidden');
    return;
  }
  el.slashPopover.innerHTML = matches
    .map(
      (p) => `
      <button type="button" class="popover-item" data-pick-slash="${escapeHtml(p.command)}">
        <span class="popover-item-main">
          <span class="popover-item-title">${escapeHtml(p.command)} · ${escapeHtml(p.label)}</span>
          <span class="popover-item-sub">${escapeHtml(p.description || `${p.mode}: ${(p.agents || []).join(' → ')}`)}</span>
        </span>
      </button>
    `
    )
    .join('');
  el.slashPopover.classList.remove('hidden');
}

function renderSettingsPlaybooks() {
  if (!el.playbooksList) return;
  el.playbooksList.innerHTML = (state.playbooks || [])
    .map(
      (p) => `
      <span class="playbook-chip">
        <span class="mono">${escapeHtml(p.command)}</span>
        <span>${escapeHtml(p.label)}</span>
        ${p.builtin ? '' : `<button type="button" class="link-btn danger" data-delete-playbook="${escapeHtml(p.id)}" aria-label="Delete playbook ${escapeHtml(p.command)}" title="Delete playbook"><span aria-hidden="true">&times;</span></button>`}
      </span>
    `
    )
    .join('');
}

// --- Boot & Spotlight Mode ---
if (new URLSearchParams(location.search).get('spotlight') === '1') {
  document.body.classList.add('spotlight-mode');
}

// Agent connections (first-run wizard + Connect hub) live in setup.js
const setup = initSetup({
  api,
  showToast,
  confirmAction,
  onAgentsChanged: () => {
    refreshAll().catch(() => {});
  },
  onSetupDone: () => el.promptInput?.focus(),
});
el.btnOpenConnect?.addEventListener('click', () => setup.openConnect());
el.btnSyncMcpInline?.addEventListener('click', () => setup.runSyncMcp());

el.btnConsensus?.addEventListener('click', () => {
  state.consensusMode = !state.consensusMode;
  if (state.consensusMode) {
    state.compareMode = false;
    state.splitMode = false;
  }
  updateRoutingUi();
});

el.btnUploadFile?.addEventListener('click', () => el.fileUploadInput?.click());
el.fileUploadInput?.addEventListener('change', () => {
  if (el.fileUploadInput.files?.length) uploadFiles(el.fileUploadInput.files);
  el.fileUploadInput.value = '';
});

el.chatForm?.addEventListener('dragover', (e) => {
  e.preventDefault();
  el.chatForm.classList.add('drag-over');
});
el.chatForm?.addEventListener('dragleave', () => el.chatForm.classList.remove('drag-over'));
el.chatForm?.addEventListener('drop', (e) => {
  e.preventDefault();
  el.chatForm.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files);
});

// The message box lines up with the thread, whose scrollbar is wide, thin or absent (Mac).
new ResizeObserver(() => {
  const width = el.chatStream.offsetWidth - el.chatStream.clientWidth;
  document.documentElement.style.setProperty('--thread-scrollbar', `${width}px`);
}).observe(el.chatStream);

// A file dropped next to the message box would otherwise open in place of Relay.
for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
}

el.promptInput?.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.items || [])]
    .filter((it) => it.kind === 'file')
    .map((it) => it.getAsFile())
    .filter(Boolean);
  if (files.length) {
    e.preventDefault();
    uploadFiles(files);
  }
});

el.promptInput?.addEventListener('input', () => {
  const val = el.promptInput.value;
  updateSplitHint();
  if (val.startsWith('/') && !val.includes(' ')) {
    renderSlashPalette(val);
  } else {
    el.slashPopover?.classList.add('hidden');
  }
});

el.slashPopover?.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick-slash]');
  if (!btn) return;
  el.promptInput.value = `${btn.dataset.pickSlash} `;
  el.slashPopover.classList.add('hidden');
  updateSplitHint();
  el.promptInput.focus();
});

el.attachedFilesBar?.addEventListener('click', (e) => {
  const upBtn = e.target.closest('[data-remove-upload]');
  if (upBtn) {
    state.uploadedAttachments = state.uploadedAttachments.filter((u) => u.id !== upBtn.dataset.removeUpload);
    renderAttachedFiles();
  }
});

document.getElementById('tab-files')?.addEventListener('click', async (e) => {
  const diffBtn = e.target.closest('[data-open-diff]');
  if (!diffBtn || !state.activeMission?.workspace_path) return;
  const rel = diffBtn.dataset.openDiff;
  try {
    const res = await api(
      `/api/workspace/diff?path=${encodeURIComponent(state.activeMission.workspace_path)}&file=${encodeURIComponent(rel)}`
    );
    openDiffViewer({ title: rel, diffText: res.diff, workspaceFile: rel });
  } catch (err) {
    showToast(`Diff error: ${err.message}`);
  }
});

el.chatStream?.addEventListener('click', async (e) => {
  const viewDiffBtn = e.target.closest('[data-view-worktree-diff]');
  if (viewDiffBtn) {
    const turn = state.turns.find((t) => t.id === viewDiffBtn.dataset.viewWorktreeDiff);
    if (turn?.metadata?.worktreePatch) {
      openDiffViewer({
        title: `${AGENT_META[turn.agent]?.short || turn.agent} Worktree Diff`,
        diffText: turn.metadata.worktreePatch,
        turnId: turn.id,
      });
    }
    return;
  }

  const failoverBtn = e.target.closest('[data-failover-agent]');
  if (failoverBtn) {
    const target = failoverBtn.dataset.failoverAgent;
    const failedTurn = state.turns.find((t) => t.id === failoverBtn.dataset.failoverTurn);
    const retryPrompt = failedTurn?.metadata?.failedPrompt || 'Continue the previous request seamlessly.';
    state.compareMode = false;
    state.consensusMode = false;
    state.splitMode = false;
    state.selectedAgent = target;
    updateRoutingUi();
    // A failed "divide the job" step is retried as the whole split, led by the other agent.
    await sendMessage(retryPrompt, [target], { allowTypedSplit: failedTurn?.metadata?.splitRole === 'plan' });
    return;
  }

  const synthBtn = e.target.closest('[data-synth-compare]');
  if (synthBtn) {
    const cmpId = synthBtn.dataset.synthCompare;
    // A reply that failed is not an option to choose from.
    const groupTurns = state.turns.filter((t) => t.metadata?.compareGroupId === cmpId && !t.metadata?.error);
    if (groupTurns.length) {
      const summary = groupTurns
        .map((t, idx) => `### Option ${idx + 1} (${t.agent}${t.metadata?.compareSlotLabel ? ` · ${t.metadata.compareSlotLabel}` : ''}):\n${t.content.slice(0, 2600)}`)
        .join('\n\n');
      await sendMessage(
        `Synthesize the strongest unified solution from these compared answers, noting key trade-offs and any dead ends to avoid:\n\n${summary}`,
        [state.selectedAgent === 'auto' ? 'claude' : state.selectedAgent]
      );
    }
    return;
  }

  const combineBtn = e.target.closest('[data-split-combine]');
  if (combineBtn) {
    const groupId = combineBtn.dataset.splitCombine;
    const workers = state.turns.filter(
      (t) => t.metadata?.splitGroupId === groupId && t.metadata?.splitRole === 'worker'
    );
    if (workers.length) {
      const reports = workers
        .map(
          (t, idx) =>
            `### Task ${idx + 1} (${AGENT_META[t.agent]?.short || t.agent}): ${t.metadata.splitTask || ''}\n${
              t.metadata.error ? '(This task did not finish.)' : t.content.slice(0, 2600)
            }`
        )
        .join('\n\n');
      await sendMessage(
        `Combine these split-work reports into one result for me: what got done in each task, anything that failed or is still open, conflicts between the parts, and the next steps.\n\n${reports}`,
        [state.selectedAgent === 'auto' ? 'claude' : state.selectedAgent]
      );
    }
    return;
  }

  const forkBtn = e.target.closest('[data-fork-turn]');
  if (forkBtn && state.activeMissionId) {
    try {
      const { mission } = await api(`/api/missions/${encodeURIComponent(state.activeMissionId)}/fork`, {
        method: 'POST',
        body: JSON.stringify({ upToTurnId: forkBtn.dataset.forkTurn }),
      });
      state.missions.unshift(mission);
      await loadMission(mission.id);
      showToast('Branched thread from checkpoint');
    } catch (err) {
      showToast(`Fork failed: ${err.message}`);
    }
  }
});

// Diff Dialog actions
el.btnCloseDiff?.addEventListener('click', () => el.diffDialog.close());
el.btnDoneDiff?.addEventListener('click', () => el.diffDialog.close());

el.btnDiffApply?.addEventListener('click', async () => {
  if (!state.diffContext?.turnId) return;
  const okToApply = await confirmAction({
    title: 'Apply this patch to your workspace?',
    message: 'The agent\'s changes are written into the files of this thread\'s workspace folder.',
    confirmLabel: 'Apply patch',
    danger: false,
  });
  if (!okToApply) return;
  try {
    await api('/api/workspace/apply-patch', {
      method: 'POST',
      body: JSON.stringify({ turnId: state.diffContext.turnId }),
    });
    el.diffDialog.close();
    await loadWorkspace(state.activeMission?.workspace_path);
    showToast('Patch applied to workspace');
  } catch (err) {
    showToast(`Apply failed: ${err.message}`);
  }
});

el.btnDiffRevert?.addEventListener('click', async () => {
  if (!state.diffContext?.workspaceFile || !state.activeMission?.workspace_path) return;
  const okToRevert = await confirmAction({
    title: 'Discard the changes to this file?',
    message: `All uncommitted changes in ${state.diffContext.workspaceFile} will be thrown away. This cannot be undone.`,
    confirmLabel: 'Revert file',
  });
  if (!okToRevert) return;
  try {
    await api('/api/workspace/revert', {
      method: 'POST',
      body: JSON.stringify({
        workspacePath: state.activeMission.workspace_path,
        file: state.diffContext.workspaceFile,
      }),
    });
    el.diffDialog.close();
    await loadWorkspace(state.activeMission.workspace_path);
    showToast(`Reverted ${state.diffContext.workspaceFile}`);
  } catch (err) {
    showToast(`Revert failed: ${err.message}`);
  }
});

const auditCurrentDiff = async (agentId) => {
  if (!state.diffContext?.diffText) return;
  const { title, diffText } = state.diffContext;
  el.diffDialog.close();
  state.compareMode = false;
  state.consensusMode = false;
  state.selectedAgent = agentId;
  updateRoutingUi();
  await sendMessage(
    `Audit this diff (${title}) for bugs, edge cases, and regressions:\n\n\`\`\`diff\n${diffText.slice(0, 12000)}\n\`\`\``,
    [agentId]
  );
};
el.btnDiffAuditCodex?.addEventListener('click', () => auditCurrentDiff('codex'));
el.btnDiffAuditClaude?.addEventListener('click', () => auditCurrentDiff('claude'));

// Custom Playbooks in Settings
el.btnAddPlaybook?.addEventListener('click', async () => {
  const command = el.pbCmd?.value.trim();
  const label = el.pbLabel?.value.trim();
  const mode = el.pbMode?.value || 'chain';
  if (!command) return;
  try {
    const res = await api('/api/playbooks', {
      method: 'POST',
      body: JSON.stringify({ command, label: label || command, mode, agents: ['gemini', 'claude', 'codex'] }),
    });
    state.playbooks = res.playbooks || state.playbooks;
    el.pbCmd.value = '';
    el.pbLabel.value = '';
    renderSettingsPlaybooks();
    showToast(`Saved ${command}`);
  } catch (err) {
    showToast(`Playbook error: ${err.message}`);
  }
});

el.playbooksList?.addEventListener('click', async (e) => {
  const del = e.target.closest('[data-delete-playbook]');
  if (!del) return;
  const id = del.dataset.deletePlaybook;
  const doomed = (state.playbooks || []).find((p) => p.id === id);
  const okToDelete = await confirmAction({
    title: 'Delete this playbook?',
    message: `${doomed?.command || 'This playbook'} will be deleted. This cannot be undone.`,
    confirmLabel: 'Delete playbook',
  });
  if (!okToDelete) return;
  const index = [...el.playbooksList.querySelectorAll('[data-delete-playbook]')].findIndex((b) => b.dataset.deletePlaybook === id);
  const res = await api(`/api/playbooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
  state.playbooks = res.playbooks || state.playbooks;
  renderSettingsPlaybooks();
  const rest = [...el.playbooksList.querySelectorAll('[data-delete-playbook]')];
  rest[Math.min(Math.max(index, 0), rest.length - 1)]?.focus();
  showToast('Playbook deleted');
});

// --- Tier 1: Export, Diagnostics, DB Backup & Auto-Updater ---
function triggerDownload(url) {
  const a = document.createElement('a');
  a.href = url;
  a.download = ''; // saves the file under the server's name for it, never opens it
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 200);
}

el.btnExportMd?.addEventListener('click', () => {
  if (!state.activeMissionId) return;
  triggerDownload(`/api/missions/${encodeURIComponent(state.activeMissionId)}/export`);
  showToast('Saving the thread as Markdown');
});

el.btnBackupDb?.addEventListener('click', () => {
  triggerDownload('/api/backup/db');
  showToast('Saving a database backup');
});

el.btnCopyDiagnostics?.addEventListener('click', async () => {
  try {
    const report = await api('/api/diagnostics');
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    showToast('Copied scrubbed bug report');
  } catch (err) {
    showToast(`Diagnostics failed: ${err.message}`);
  }
});

async function checkUpdatesSilent(notifyAlways = false) {
  try {
    const res = await api('/api/update/check');
    if (res.updateAvailable) {
      state.availableUpdate = res;
      if (el.updateBannerText) {
        el.updateBannerText.textContent = `v${res.latestVersion} available · Update`;
      }
      el.updateBanner?.classList.remove('hidden');
      if (notifyAlways) showToast(`Update v${res.latestVersion} ready`);
    } else {
      state.availableUpdate = null;
      el.updateBanner?.classList.add('hidden');
      if (notifyAlways) {
        showToast(res.message || `Up to date (v${res.currentVersion})`);
      }
    }
  } catch (err) {
    if (notifyAlways) showToast(`Update check failed: ${err.message}`);
  }
}

el.btnCheckUpdates?.addEventListener('click', async () => {
  el.btnCheckUpdates.disabled = true;
  try {
    await checkUpdatesSilent(true);
  } finally {
    el.btnCheckUpdates.disabled = false;
  }
});

el.updateBanner?.addEventListener('click', async () => {
  const upd = state.availableUpdate;
  if (!upd) return;
  if (upd.canAutoInstall) {
    el.updateBanner.disabled = true;
    showToast(`Downloading and verifying v${upd.latestVersion}…`);
    try {
      // The server decides what to download (pinned repository) and checks its SHA-256.
      const update = await api('/api/update/install', { method: 'POST', body: '{}' });
      if (update.manual) {
        el.updateBannerText.textContent = `v${upd.latestVersion}: quit Relay, then drag the new one to Applications`;
        el.updateBanner.disabled = false;
        showToast('The new version is open in Finder. Quit Relay Hub, then drag it onto Applications.');
      } else showToast('Update verified — installing. Relay will restart shortly');
    } catch (err) {
      showToast(`Update was not installed: ${err.message}`, { error: true });
      el.updateBanner.disabled = false;
      if (upd.releaseUrl) openExternalUrl(upd.releaseUrl);
    }
  } else if (upd.releaseUrl) {
    openExternalUrl(upd.releaseUrl);
  }
});

el.btnSyncNativeMemory?.addEventListener('click', async () => {
  el.btnSyncNativeMemory.disabled = true;
  try {
    const res = await api('/api/memories/sync-native', {
      method: 'POST',
      body: JSON.stringify({
        missionId: state.activeMissionId,
        workspacePath: state.activeMission?.workspace_path || null,
      }),
    });
    showToast(`Synced ${res.memoriesCount} memories to ${res.syncedCount} native agent file(s)`);
  } catch (err) {
    showToast(`Native sync failed: ${err.message}`);
  } finally {
    el.btnSyncNativeMemory.disabled = false;
  }
});

// Clear usage limit badges (from sidebar or composer) & quick-switch from composer limit banner
document.addEventListener('click', async (e) => {
  const clearLim = e.target.closest('[data-clear-limit]');
  if (clearLim) {
    const agId = clearLim.dataset.clearLimit;
    try {
      await api(`/api/usage-limits/${encodeURIComponent(agId)}`, { method: 'DELETE' });
      if (state.status?.agents?.[agId]) state.status.agents[agId].usageLimit = null;
      renderStatus();
      showToast(`Cleared ${AGENT_META[agId]?.short || agId} limit flag`);
    } catch {}
    return;
  }
  const swBtn = e.target.closest('[data-switch-agent]');
  if (swBtn) {
    state.compareMode = false;
    state.consensusMode = false;
    state.selectedAgent = swBtn.dataset.switchAgent;
    updateRoutingUi();
    el.promptInput?.focus();
  }
});

// Boot: the chat is shown as soon as it is there. Sign-in and update checks take seconds and
// run behind it.
refreshAll()
  .catch((err) => showToast(`Failed to connect: ${err.message}`, { error: true }))
  .finally(() => {
    requestAnimationFrame(() => {
      starfield.recenter?.();
      el.splashVeil?.classList.add('done');
      setTimeout(() => el.splashVeil?.remove(), 320);
    });
    checkUpdatesSilent(false);
    // The model lists of saved API keys come from the providers, which nobody should wait for.
    if (Object.values(state.status?.agents || {}).some((a) => a.hasApiKey)) {
      setTimeout(async () => {
        const later = await api('/api/status').catch(() => null);
        for (const [id, agent] of Object.entries(later?.agents || {})) {
          if (state.status?.agents?.[id]) state.status.agents[id].availableModels = agent.availableModels;
        }
        if (later) renderModelPicker();
      }, 3000);
    }
    // First launch (or an unfinished setup): choose agents, sign in, and prove each one answers
    // before the user ever types a message.
    if (!document.body.classList.contains('spotlight-mode')) {
      Promise.resolve(setup.maybeStartFirstRun()).catch(() => {});
    }
  });
