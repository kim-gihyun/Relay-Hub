import { escapeHtml, renderMarkdown } from './markdown.js';
import { initStarfield } from './particles.js';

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
  { id: 'default', label: 'Default', short: 'Default', sub: 'Standard approvals' },
  { id: 'auto', label: 'Auto Edits', short: 'Auto Edits', sub: 'Approve file edits' },
  { id: 'plan', label: 'Plan Mode', short: 'Plan', sub: 'Read-only planning' },
  { id: 'bypass', label: 'Bypass All', short: 'Bypass', sub: 'Skip all permissions' },
];

const CAPABILITY_TOGGLES = [
  { key: 'ultraCode', label: 'UltraCode', sub: 'Max effort + deep autonomy', agents: ['claude', 'codex', 'gemini'] },
  { key: 'worktree', label: 'Git Worktree', sub: 'Isolated branch per run', agents: ['claude', 'codex', 'gemini'] },
  { key: 'subagents', label: 'Subagents', sub: 'Multi-agent delegation', agents: ['claude', 'codex', 'gemini'] },
  { key: 'reviewMode', label: 'Code Review', sub: 'UltraReview / diff audit', agents: ['claude', 'codex', 'gemini'] },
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
  sandbox: false,
};

const FALLBACK_MODELS = {
  claude: [
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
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
    claude: 'claude-opus-5-5',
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
  attachedFiles: [],
  uploadedAttachments: [],
  playbooks: [],
  diffContext: null,
  availableUpdate: null,
  streaming: false,
  abortController: null,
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
  btnModeMenu: document.getElementById('btn-mode-menu'),
  modeTriggerLabel: document.getElementById('mode-trigger-label'),
  modePopover: document.getElementById('mode-popover'),
  modePermList: document.getElementById('mode-perm-list'),
  modeTogglesList: document.getElementById('mode-toggles-list'),
  splashVeil: document.getElementById('splash-veil'),
  btnCompare: document.getElementById('btn-compare-mode'),
  btnConsensus: document.getElementById('btn-consensus-mode'),
  btnChain: document.getElementById('btn-chain-preset'),
  btnOpenConnect: document.getElementById('btn-open-connect'),
  btnSyncMcpInline: document.getElementById('btn-sync-mcp-inline'),
  btnUploadFile: document.getElementById('btn-upload-file'),
  fileUploadInput: document.getElementById('file-upload-input'),
  slashPopover: document.getElementById('slash-popover'),
  connectDialog: document.getElementById('connect-dialog'),
  connectAgentsList: document.getElementById('connect-agents-list'),
  connectMcpGrid: document.getElementById('connect-mcp-grid'),
  btnConnectSyncMcp: document.getElementById('btn-connect-sync-mcp'),
  btnConnectUpdateClis: document.getElementById('btn-connect-update-clis'),
  btnConnectRefresh: document.getElementById('btn-connect-refresh'),
  btnCloseConnect: document.getElementById('btn-close-connect'),
  btnDoneConnect: document.getElementById('btn-done-connect'),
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
  btnInspectHandoff: document.getElementById('btn-inspect-handoff'),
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
  settingUpdateRepo: document.getElementById('setting-update-repo'),
  btnCheckUpdates: document.getElementById('btn-check-updates'),
  btnCopyDiagnostics: document.getElementById('btn-copy-diagnostics'),
  btnBackupDb: document.getElementById('btn-backup-db'),
  settingsVersionLabel: document.getElementById('settings-version-label'),
  btnCloseSettings: document.getElementById('btn-close-settings'),
  btnCancelSettings: document.getElementById('btn-cancel-settings'),
  handoffDialog: document.getElementById('handoff-dialog'),
  handoffPreviewMeta: document.getElementById('handoff-preview-meta'),
  handoffPreviewJson: document.getElementById('handoff-preview-json'),
  btnCloseHandoff: document.getElementById('btn-close-handoff'),
  btnDoneHandoff: document.getElementById('btn-done-handoff'),
  btnCopyHandoff: document.getElementById('btn-copy-handoff'),
  toast: document.getElementById('toast'),
};

let toastTimer = null;
function showToast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 2600);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function closeAllPopovers() {
  el.modelPopover?.classList.add('hidden');
  el.thinkingPopover?.classList.add('hidden');
  el.modePopover?.classList.add('hidden');
  el.btnModelMenu?.setAttribute('aria-expanded', 'false');
  el.btnThinkingMenu?.setAttribute('aria-expanded', 'false');
  el.btnModeMenu?.setAttribute('aria-expanded', 'false');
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
        <button type="button" class="popover-item ${active ? 'active' : ''}" data-pick-model="${escapeHtml(m.id)}" data-agent="${agentId}" role="option" aria-selected="${active}">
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
  const current = state.selectedThinking[agentId] || 'high';
  el.thinkingPopoverList.innerHTML = THINKING_OPTIONS.map((opt) => {
    const active = opt.id === current;
    return `
      <button type="button" class="popover-item ${active ? 'active' : ''}" data-pick-thinking="${opt.id}" data-agent="${agentId}" role="option" aria-selected="${active}">
        <span class="popover-thinking-row">
          <span class="depth-bars">${renderDepthBarsHtml(opt.level)}</span>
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

  el.modePermList.innerHTML = PERM_OPTIONS.map((p) => {
    const active = (opts.permissionMode || 'default') === p.id;
    return `
      <button type="button" class="popover-item ${active ? 'active' : ''}" data-pick-perm="${p.id}" data-agent="${agentId}">
        <span class="popover-item-main">
          <span class="popover-item-title">${p.label}</span>
          <span class="popover-item-sub">${p.sub}</span>
        </span>
        ${active ? CHECK_SVG : ''}
      </button>
    `;
  }).join('');

  el.modeTogglesList.innerHTML = CAPABILITY_TOGGLES.filter((c) => c.agents.includes(agentId))
    .map((c) => {
      const isOn = Boolean(opts[c.key]);
      return `
        <button type="button" class="popover-item ${isOn ? 'on' : ''}" data-toggle-cap="${c.key}">
          <span class="popover-item-main">
            <span class="popover-item-title">${c.label}</span>
            <span class="popover-item-sub">${c.sub}</span>
          </span>
          <span class="toggle-switch" aria-hidden="true"></span>
        </button>
      `;
    })
    .join('');

  const permMeta = PERM_OPTIONS.find((p) => p.id === (opts.permissionMode || 'default')) || PERM_OPTIONS[0];
  const labelParts = [];
  if (opts.ultraCode) labelParts.push('Ultra');
  if (permMeta.id !== 'default' || !opts.ultraCode) labelParts.push(permMeta.short);
  el.modeTriggerLabel.textContent = labelParts.join(' · ');
  el.btnModeMenu.classList.toggle('mode-warn', opts.permissionMode === 'bypass');
  el.btnModeMenu.classList.toggle('mode-ultra', opts.permissionMode !== 'bypass' && Boolean(opts.ultraCode));
}

function renderModelPicker() {
  if (!el.modelPopoverWrap || !el.thinkingPopoverWrap) return;
  if (state.compareMode || state.selectedAgent === 'auto') {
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
  el.thinkingTriggerLabel.textContent = tOpt.short;
  el.thinkingTriggerBars.innerHTML = renderDepthBarsHtml(tOpt.level);

  renderModelPopoverList(el.modelFilterInput?.value || '');
  renderThinkingPopoverList();
  renderModePopover();
}

function updateRoutingUi() {
  document.querySelectorAll('.agent-pill[data-agent]').forEach((btn) => {
    btn.classList.toggle(
      'active',
      !state.compareMode && !state.consensusMode && btn.dataset.agent === state.selectedAgent
    );
  });
  el.btnCompare.classList.toggle('active', state.compareMode);
  el.btnConsensus?.classList.toggle('active', state.consensusMode);
  renderModelPicker();

  if (state.consensusMode) {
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
      const badgeText = hasLimit ? 'LIMIT' : a.resolvedMode === 'sim' ? 'SIM' : a.resolvedMode.toUpperCase();
      const titleText = hasLimit
        ? `${AGENT_META[a.id].short} usage limit: ${a.usageLimit.resetText || a.usageLimit.reason} (click LIMIT to clear)`
        : `${a.model}${a.webBridgeConnected ? ' · Live Browser Tab' : ''}`;
      return `
        <div class="agent-status-row" title="${escapeHtml(titleText)}">
          <div class="agent-status-left">
            <span class="dot dot-${a.id}"></span>
            <span>${escapeHtml(AGENT_META[a.id].short)}</span>
          </div>
          <span class="mode-badge ${badgeClass}" ${hasLimit ? `data-clear-limit="${a.id}"` : ''}>${badgeText}</span>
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
      return `
        <div class="mission-item ${active}" data-mission-id="${m.id}">
          <div class="mission-item-main">
            <span class="dot ${dotClass}"></span>
            <div class="mission-item-title">${escapeHtml(m.title)}</div>
          </div>
          <button class="mission-delete-btn" data-delete-mission="${m.id}" title="Delete" aria-label="Delete thread">
            <svg width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6">
              <path d="M5.5 6h9M8 6V4.5h4V6M7 6v9.5h6V6" stroke-linecap="round" stroke-linejoin="round"></path>
            </svg>
          </button>
        </div>
      `;
    })
    .join('');
}

function renderTurnElement(turn) {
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
      <pre class="mono">${escapeHtml(JSON.stringify(meta.packet || { summary: turn.content }, null, 2))}</pre>
    `;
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

  const otherAgents = ['claude', 'codex', 'gemini'].filter((id) => id !== turn.agent);
  const diffBtn = meta.worktreePatch
    ? `<button class="continue-chip" data-view-worktree-diff="${escapeHtml(turn.id)}">View Diff</button>`
    : '';
  const failoverRow =
    meta.error && Array.isArray(meta.failoverCandidates)
      ? meta.failoverCandidates
          .map(
            (target) => `
            <button class="continue-chip failover-chip" data-failover-agent="${target}" data-failover-turn="${escapeHtml(turn.id)}">
              <span class="dot dot-${target}"></span>
              <span>Failover &rarr; ${AGENT_META[target].short}</span>
            </button>`
          )
          .join('')
      : '';

  const forkBtn = turn.id
    ? `<button class="continue-chip" data-fork-turn="${escapeHtml(turn.id)}" title="Branch thread from here">Fork</button>`
    : '';

  const continueRow =
    turn.role === 'assistant'
      ? `<div class="turn-actions">
          ${failoverRow}
          ${diffBtn}
          ${otherAgents
            .map(
              (target) => `
              <button class="continue-chip" data-continue-agent="${target}" data-from-agent="${escapeHtml(turn.agent)}">
                <span class="dot dot-${target}"></span>
                <span>&rarr; ${AGENT_META[target].short}</span>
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
        <span>${escapeHtml(agentInfo.short)}</span>
        ${slotBadge}
        ${verifyBadge}
        ${consensusBadge}
      </div>
      <div class="turn-meta">
        <span>${telemetry.join(' · ')}</span>
      </div>
    </div>
    ${limitBannerHtml}
    ${traceHtml}
    <div class="turn-body">${renderMarkdown(turn.content)}${userThumbs}</div>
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

function renderTurns() {
  el.chatStream.innerHTML = '';
  if (!state.turns.length) {
    starfield.setMode('ring');
    el.chatStream.innerHTML = `
      <div class="orbital-welcome">
        <h1>Relay</h1>
        <div class="orbital-quick-links">
          <button type="button" class="orbital-link" data-quick-agent="claude"><span class="dot dot-claude"></span>Claude Code</button>
          <button type="button" class="orbital-link" data-quick-agent="codex"><span class="dot dot-codex"></span>Codex</button>
          <button type="button" class="orbital-link" data-quick-agent="gemini"><span class="dot dot-gemini"></span>Antigravity</button>
          <button type="button" class="orbital-link" data-quick-chain="1">Chain</button>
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
        const footer = document.createElement('div');
        footer.className = 'compare-group-footer';
        footer.innerHTML = `<button type="button" class="continue-chip" data-synth-compare="${escapeHtml(cmpId)}">Synthesize Best of All</button>`;
        wrap.appendChild(footer);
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
  el.memoryList.innerHTML = state.memories
    .map(
      (m) => `
      <div class="memory-item" data-memory-id="${m.id}">
        <div class="memory-item-head">
          <div>
            <span class="tag ${m.category === 'rejected' ? 'tag-rejected' : ''}">${escapeHtml(m.category === 'rejected' ? 'dead end' : m.category)}</span>
            <span class="tag">${escapeHtml(m.scope)}</span>
            <span>${escapeHtml(m.source_agent)}</span>
          </div>
          <div class="mini-actions">
            <button class="link-btn ${m.pinned ? 'active' : ''}" data-pin-memory="${m.id}" data-pinned="${m.pinned ? '1' : '0'}">${m.pinned ? 'Pinned' : 'Pin'}</button>
            <button class="link-btn danger" data-delete-memory="${m.id}">Remove</button>
          </div>
        </div>
        <div class="memory-content">${escapeHtml(m.content)}</div>
      </div>
    `
    )
    .join('');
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
    el.externalSessionList.innerHTML = '<div class="empty-note">—</div>';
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
            <button class="link-btn" data-pull-session="${s.id}" title="Import into current thread">Pull</button>
            <button class="link-btn" data-continue-session="${s.id}" title="Pull and continue with selected agent">Continue</button>
            <button class="link-btn" data-fanout-session="${s.id}" title="Pull and Compare across connected agents in parallel">Fan-Out</button>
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
  try {
    state.workspaceInfo = await api(`/api/workspace?path=${encodeURIComponent(wsPath)}`);
  } catch {
    state.workspaceInfo = null;
  }
  renderWorkspace();
}

async function loadMission(missionId) {
  const data = await api(`/api/missions/${encodeURIComponent(missionId)}`);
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
  await loadWorkspace(data.mission.workspace_path);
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

async function sendMessage(rawPrompt, overrideAgents = null, extraBody = {}) {
  if (!state.activeMissionId || state.streaming) return;
  const prompt = rawPrompt.trim();
  if (!prompt) return;

  const liveIds = Object.values(state.status?.agents || {})
    .filter((a) => a.live)
    .map((a) => a.id);
  const isCompareReq = Boolean(extraBody.compare || (state.compareMode && !overrideAgents));
  const agents =
    overrideAgents ||
    (isCompareReq ? (liveIds.length ? liveIds : ['claude', 'codex', 'gemini']) : [state.selectedAgent]);

  state.streaming = true;
  state.abortController = new AbortController();
  el.btnSend.disabled = true;
  el.btnStop.classList.remove('hidden');

  const liveStreams = new Map();
  const liveTickTimer = setInterval(() => {
    const now = Date.now();
    for (const entry of liveStreams.values()) {
      const elapsed = now - entry.startedAt;
      if (entry.statElapsedEl) entry.statElapsedEl.textContent = formatClock(elapsed);
      if (entry.statEtaEl) entry.statEtaEl.textContent = estimateRemainingLabel(entry, elapsed);
    }
    renderLiveAgentsBar(liveStreams);
  }, 1000);

  try {
    const res = await fetch(`/api/missions/${encodeURIComponent(state.activeMissionId)}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: state.abortController.signal,
      body: JSON.stringify({
        prompt,
        agents,
        compare: isCompareReq,
        consensus: state.consensusMode && !overrideAgents && !extraBody.compare,
        models: state.selectedModels,
        thinking: state.selectedThinking,
        options: state.agentOptions,
        attachedFiles: state.attachedFiles,
        attachments: state.uploadedAttachments,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() || '';

      for (const rawEvent of chunks) {
        let eventName = 'message';
        let dataLine = '';
        for (const line of rawEvent.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        const payload = JSON.parse(dataLine);

        if (eventName === 'user_turn' || eventName === 'handoff') {
          clearOrbitalWelcome();
          if (eventName === 'handoff') {
            starfield.triggerPulse();
          }
          state.turns.push(payload);
          el.chatStream.appendChild(renderTurnElement(payload));
          el.chatStream.scrollTop = el.chatStream.scrollHeight;
        } else if (eventName === 'agent_start') {
          clearOrbitalWelcome();
          const placeholder = {
            id: payload.streamId,
            role: 'assistant',
            agent: payload.agent,
            mode: 'streaming',
            content: '',
            created_at: new Date().toISOString(),
            metadata: {
              compareGroupId: payload.compareGroupId || null,
              compareSlotLabel: payload.compareSlotLabel || null,
            },
          };
          const node = renderTurnElement(placeholder);
          const bodyEl = node.querySelector('.turn-body');
          const activityMapEl = buildLiveActivityMapEl(payload.agent);
          bodyEl.parentNode.insertBefore(activityMapEl, bodyEl);
          bodyEl.classList.add('streaming-cursor');
          if (payload.compareGroupId) {
            let wrap = el.chatStream.querySelector(`.compare-group-wrap[data-compare-group="${payload.compareGroupId}"]`);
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
              entry.thinkingLineEl.textContent = `“${payload.label}”`;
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
            el.chatStream.scrollTop = el.chatStream.scrollHeight;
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
            entry.bodyEl.innerHTML = renderMarkdown(entry.text);
            el.chatStream.scrollTop = el.chatStream.scrollHeight;
          }
        } else if (eventName === 'agent_done' || eventName === 'agent_error') {
          const entry = liveStreams.get(payload.streamId);
          liveStreams.delete(payload.streamId);
          renderLiveAgentsBar(liveStreams);
          const finalTurn = payload.turn;
          if (finalTurn) {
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
          el.chatStream.scrollTop = el.chatStream.scrollHeight;
        } else if (eventName === 'done') {
          const mData = await api('/api/missions');
          state.missions = mData.missions || [];
          renderMissions();
        }
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') {
      showToast(`Error: ${err.message}`);
    }
  } finally {
    clearInterval(liveTickTimer);
    for (const entry of liveStreams.values()) {
      entry.bodyEl?.classList.remove('streaming-cursor');
      if (entry.activityLabelEl) entry.activityLabelEl.textContent = 'Stopped';
      entry.activityMapEl?.querySelectorAll('.activity-dot').forEach((d) => (d.style.animation = 'none'));
    }
    liveStreams.clear();
    renderLiveAgentsBar(liveStreams);
    state.streaming = false;
    state.abortController = null;
    state.uploadedAttachments = [];
    renderAttachedFiles();
    el.btnSend.disabled = false;
    el.btnStop.classList.add('hidden');
  }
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
  if (el.settingUpdateRepo) el.settingUpdateRepo.value = cfg.updateRepo || '';
  if (el.settingsVersionLabel) el.settingsVersionLabel.textContent = `v${state.status.version || '0.5.0'}`;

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
              <label>Mode</label>
              <select name="${id}_mode">
                <option value="auto" ${a.mode === 'auto' ? 'selected' : ''}>Auto</option>
                <option value="cli" ${a.mode === 'cli' ? 'selected' : ''}>CLI</option>
                <option value="api" ${a.mode === 'api' ? 'selected' : ''}>API</option>
                <option value="web" ${a.mode === 'web' ? 'selected' : ''}>Web</option>
                <option value="sim" ${a.mode === 'sim' ? 'selected' : ''}>Sim</option>
              </select>
            </div>
            <div class="settings-field">
              <label>Model</label>
              <input name="${id}_model" list="models-${id}" type="text" value="${escapeHtml(a.model)}" />
              <datalist id="models-${id}">${presets}</datalist>
            </div>
            <div class="settings-field">
              <label>Thinking</label>
              <select name="${id}_thinking">
                <option value="minimal" ${(a.thinking || 'high') === 'minimal' ? 'selected' : ''}>Min</option>
                <option value="low" ${(a.thinking || 'high') === 'low' ? 'selected' : ''}>Low</option>
                <option value="medium" ${(a.thinking || 'high') === 'medium' ? 'selected' : ''}>Med</option>
                <option value="high" ${(a.thinking || 'high') === 'high' ? 'selected' : ''}>High</option>
                <option value="xhigh" ${(a.thinking || 'high') === 'xhigh' ? 'selected' : ''}>XHigh</option>
                <option value="max" ${(a.thinking || 'high') === 'max' ? 'selected' : ''}>Max</option>
              </select>
            </div>
            <div class="settings-field">
              <label>API Key ${a.hasApiKey ? `<button type="button" class="link-btn danger" data-clear-key="${id}" style="margin-left:6px">Clear</button>` : ''}</label>
              <input name="${id}_apiKey" type="password" placeholder="${a.hasApiKey ? 'Saved (CLI preferred in Auto)' : 'Optional'}" autocomplete="off" />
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
  if (state.compareMode) state.consensusMode = false;
  updateRoutingUi();
});

async function applySelectedModel(chosenModel) {
  const agentId = state.selectedAgent;
  if (!agentId || agentId === 'auto' || !chosenModel) return;
  state.selectedModels[agentId] = chosenModel;
  renderModelPicker();
  closeAllPopovers();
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
  renderModelPicker();
  closeAllPopovers();
  try {
    const updated = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ agents: { [agentId]: { thinking: depth } } }),
    });
    state.status = { ...state.status, agents: updated.agents, config: updated.config };
    renderStatus();
    showToast(`${AGENT_META[agentId].short} · ${depth}`);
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
  if (e.key === 'Enter') {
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

el.btnModeMenu?.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = !el.modePopover.classList.contains('hidden');
  closeAllPopovers();
  if (!isOpen) {
    renderModePopover();
    el.modePopover.classList.remove('hidden');
    el.btnModeMenu.setAttribute('aria-expanded', 'true');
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
  if (e.key === 'Escape') closeAllPopovers();
});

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
  if (!text.trim()) return;
  el.promptInput.value = '';
  await sendMessage(text);
});

el.promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    el.chatForm.requestSubmit();
  }
});

el.btnStop.addEventListener('click', () => {
  state.abortController?.abort();
});

el.chatStream.addEventListener('click', async (e) => {
  const quickAgent = e.target.closest('[data-quick-agent]');
  if (quickAgent) {
    state.compareMode = false;
    state.selectedAgent = quickAgent.dataset.quickAgent;
    updateRoutingUi();
    el.promptInput.focus();
    return;
  }
  const quickChain = e.target.closest('[data-quick-chain]');
  if (quickChain) {
    el.promptInput.value = '/chain @gemini -> @claude -> @codex ';
    el.promptInput.focus();
    return;
  }
  const patchBtn = e.target.closest('[data-apply-patch]');
  if (patchBtn) {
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
  showToast(paused ? 'Particle motion paused' : 'Particle motion active');
});

el.btnToggleTheme.addEventListener('click', () => {
  const root = document.documentElement;
  const next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  root.setAttribute('data-theme', next);
  starfield.setTheme(next);
  localStorage.setItem('relay-theme-v2', next);
});

const savedTheme = localStorage.getItem('relay-theme-v2') || 'light';
document.documentElement.setAttribute('data-theme', savedTheme);
starfield.setTheme(savedTheme);

el.btnNewMission.addEventListener('click', async () => {
  const data = await api('/api/missions', {
    method: 'POST',
    body: JSON.stringify({
      title: `Mission ${state.missions.length + 1}`,
      workspacePath: state.activeMission?.workspace_path || state.status?.config?.defaultWorkspace || '',
      activeAgent: state.selectedAgent,
    }),
  });
  state.missions.unshift(data.mission);
  await loadMission(data.mission.id);
  el.missionTitleInput.select();
});

el.missionList.addEventListener('click', async (e) => {
  const delBtn = e.target.closest('[data-delete-mission]');
  if (delBtn) {
    e.stopPropagation();
    const id = delBtn.dataset.deleteMission;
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
    showToast('Mission deleted');
    return;
  }

  const row = e.target.closest('[data-mission-id]');
  if (row) {
    await loadMission(row.dataset.missionId);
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
document.querySelectorAll('.tab-btn').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((t) => {
      t.classList.remove('active');
      t.setAttribute('aria-selected', 'false');
    });
    document.querySelectorAll('.inspector-panel').forEach((p) => p.classList.remove('active'));
    tab.classList.add('active');
    tab.setAttribute('aria-selected', 'true');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
  });
});

el.btnToggleInspector.addEventListener('click', () => {
  el.shell.classList.toggle('inspector-collapsed');
  requestAnimationFrame(() => starfield.recenter?.());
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
    await api(`/api/memories/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.memories = state.memories.filter((m) => m.id !== id);
    renderMemories();
  }
});

// Workspace & File Attachments
el.workspacePathForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.activeMissionId) return;
  const workspacePath = el.workspacePathInput.value.trim();
  await api(`/api/missions/${encodeURIComponent(state.activeMissionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ workspacePath }),
  });
  state.activeMission.workspace_path = workspacePath;
  await loadWorkspace(workspacePath);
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
    await navigator.clipboard.writeText(target.textContent);
    showToast('Copied to clipboard');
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
      updateRepo: el.settingUpdateRepo ? el.settingUpdateRepo.value.trim() : '',
      agents: agentsPatch,
    }),
  });
  state.status = { ...state.status, agents: updated.agents, config: updated.config };
  renderStatus();
  el.settingsDialog.close();
  showToast('Agent settings saved');
});

// Handoff Packet Preview Modal
el.btnInspectHandoff.addEventListener('click', async () => {
  if (!state.activeMissionId) return;
  const compiled = await api(
    `/api/missions/${encodeURIComponent(state.activeMissionId)}/handoff?to=${encodeURIComponent(state.selectedAgent)}`
  );
  el.handoffPreviewMeta.textContent = `Target: ${state.selectedAgent} · ~${compiled.approxTokens} tokens · Redacted secrets: ${compiled.redactionInfo.redactedCount}`;
  el.handoffPreviewJson.textContent = JSON.stringify(compiled.packet, null, 2);
  el.handoffDialog.showModal();
});

el.btnCloseHandoff.addEventListener('click', () => el.handoffDialog.close());
el.btnDoneHandoff.addEventListener('click', () => el.handoffDialog.close());
el.btnCopyHandoff.addEventListener('click', async () => {
  await navigator.clipboard.writeText(el.handoffPreviewJson.textContent);
  showToast('Copied Handoff Packet JSON');
});

// --- Connect Agents Onboarding Hub ---
async function openConnectModal() {
  el.connectDialog.showModal();
  await renderConnectModal();
}

async function renderConnectModal() {
  el.connectAgentsList.innerHTML = '<div class="empty-note">Checking agents...</div>';
  try {
    const data = await api('/api/onboarding/status');
    const webUrls = {
      claude: 'https://claude.ai',
      codex: 'https://chatgpt.com',
      gemini: 'https://gemini.google.com',
    };
    const signInLabels = {
      claude: 'Sign in with Claude',
      codex: 'Sign in with ChatGPT',
      gemini: 'CLI Sign In (GCP)',
    };
    const connectLabels = {
      claude: 'Claude Code',
      codex: 'Codex (ChatGPT)',
      gemini: 'Antigravity (Gemini Web / API)',
    };
    el.connectAgentsList.innerHTML = data.agents
      .map((a) => {
        const statusText = a.cliSignedIn
          ? a.authSource || 'Signed In'
          : a.webBridgeConnected
            ? 'Web Tab Live'
            : a.hasApiKey
              ? 'API Ready'
              : a.id === 'gemini'
                ? 'Use Free API Key or Web Tab'
                : a.cliAvailable
                  ? 'Ready to Sign In'
                  : 'Not Installed';
        const cliAction =
          a.id === 'gemini' && !a.hasGcpProject
            ? ''
            : !a.cliAvailable
              ? `<button type="button" class="btn-subtle" data-install-cli="${a.id}">Install CLI</button>`
              : `<button type="button" class="btn-subtle" data-login-cli="${a.id}">${a.cliSignedIn ? 'Switch Account' : signInLabels[a.id] || 'Sign In'}</button>`;
        const geminiHint =
          a.id === 'gemini' && !a.ready
            ? `<div class="connect-hint">Click <strong>Get Free API Key</strong> → paste key → <strong>Save &amp; Test</strong> (or load the Relay browser extension &amp; open gemini.google.com).</div>`
            : '';
        return `
          <div class="connect-card">
            <div class="connect-card-head">
              <div class="agent-status-left">
                <span class="dot dot-${a.id}"></span>
                <strong>${escapeHtml(connectLabels[a.id] || a.label)}</strong>
              </div>
              <span class="connect-status ${a.ready ? 'ready' : ''}">${escapeHtml(statusText)}</span>
            </div>
            <div class="connect-card-row">
              ${cliAction}
              ${a.id === 'gemini' ? '<button type="button" class="btn-subtle" data-open-url="https://aistudio.google.com/apikey">Get Free API Key</button>' : ''}
              <button type="button" class="btn-subtle" data-open-url="${webUrls[a.id]}">Open Web</button>
              <input class="connect-key-input" type="password" data-quick-key="${a.id}" placeholder="${a.hasApiKey ? 'API key saved (replace...)' : a.id === 'gemini' ? 'Paste Google AI Studio key...' : 'Or paste API key...'}" />
              <button type="button" class="btn-subtle" data-save-test="${a.id}">${a.id === 'gemini' ? 'Save & Test' : 'Test'}</button>
            </div>
            ${geminiHint}
            <div class="connect-card-row hidden" data-auth-code-row="${a.id}">
              <input class="connect-key-input" type="text" data-auth-code-input="${a.id}" placeholder="If browser gave a code, paste it here..." autocomplete="off" />
              <button type="button" class="btn-primary" data-submit-auth-code="${a.id}">Complete Sign-In</button>
              <button type="button" class="btn-subtle hidden" data-auth-url-link="${a.id}" data-open-url="">Open Link</button>
            </div>
          </div>
        `;
      })
      .join('');

    el.connectMcpGrid.innerHTML = data.mcpApps
      .map(
        (m) => `
        <div class="mcp-app-pill ${m.registered ? 'linked' : ''}" title="${escapeHtml(m.path)}">
          <span>${escapeHtml(m.label)}</span>
          <span class="mcp-dot"></span>
        </div>
      `
      )
      .join('');
  } catch (err) {
    el.connectAgentsList.innerHTML = `<div class="empty-note">Error: ${escapeHtml(err.message)}</div>`;
  }
}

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
        ${p.builtin ? '' : `<button type="button" class="link-btn danger" data-delete-playbook="${escapeHtml(p.id)}">&times;</button>`}
      </span>
    `
    )
    .join('');
}

// --- Boot & Spotlight Mode ---
if (new URLSearchParams(location.search).get('spotlight') === '1') {
  document.body.classList.add('spotlight-mode');
}

// Wire new UI events
el.btnOpenConnect?.addEventListener('click', openConnectModal);
el.btnCloseConnect?.addEventListener('click', () => el.connectDialog.close());
el.btnDoneConnect?.addEventListener('click', () => el.connectDialog.close());
el.btnConnectRefresh?.addEventListener('click', async () => {
  await renderConnectModal();
  await refreshAll();
});

el.btnConnectUpdateClis?.addEventListener('click', async () => {
  el.btnConnectUpdateClis.disabled = true;
  el.btnConnectUpdateClis.textContent = 'Updating...';
  try {
    await api('/api/onboarding/update-clis', { method: 'POST' });
    showToast('Updated Claude, Codex & Gemini CLIs to latest');
    await renderConnectModal();
    await refreshAll();
  } catch (err) {
    showToast(`CLI update failed: ${err.message}`);
  } finally {
    el.btnConnectUpdateClis.disabled = false;
    el.btnConnectUpdateClis.textContent = 'Update CLIs';
  }
});

const runSyncMcp = async () => {
  try {
    const res = await api('/api/onboarding/sync-mcp', { method: 'POST' });
    const count = (res.mcpApps || []).filter((m) => m.registered).length;
    showToast(`Synced Relay MCP to ${count} apps`);
    if (el.connectDialog.open) await renderConnectModal();
  } catch (err) {
    showToast(`MCP sync failed: ${err.message}`);
  }
};
el.btnConnectSyncMcp?.addEventListener('click', runSyncMcp);
el.btnSyncMcpInline?.addEventListener('click', runSyncMcp);

el.connectAgentsList?.addEventListener('click', async (e) => {
  const openUrlBtn = e.target.closest('[data-open-url]');
  if (openUrlBtn) {
    const targetUrl = openUrlBtn.dataset.openUrl;
    if (targetUrl) {
      api('/api/open-url', { method: 'POST', body: JSON.stringify({ url: targetUrl }) }).catch(() => {
        window.open(targetUrl, '_blank', 'noopener');
      });
    }
    return;
  }

  const instBtn = e.target.closest('[data-install-cli]');
  if (instBtn) {
    const id = instBtn.dataset.installCli;
    instBtn.disabled = true;
    instBtn.textContent = 'Installing...';
    try {
      await api('/api/onboarding/install-cli', { method: 'POST', body: JSON.stringify({ agentId: id }) });
      showToast(`Installed ${id} CLI`);
      await renderConnectModal();
      await refreshAll();
    } catch (err) {
      showToast(`Install failed: ${err.message}`);
      instBtn.disabled = false;
      instBtn.textContent = 'Install CLI';
    }
    return;
  }

  const loginBtn = e.target.closest('[data-login-cli]');
  if (loginBtn) {
    const id = loginBtn.dataset.loginCli;
    loginBtn.disabled = true;
    const origText = loginBtn.textContent;
    loginBtn.textContent = 'Opening browser...';
    try {
      const res = await api('/api/onboarding/login-cli', { method: 'POST', body: JSON.stringify({ agentId: id }) });
      if (res.needsCodeOption) {
        const codeRow = el.connectAgentsList.querySelector(`[data-auth-code-row="${id}"]`);
        codeRow?.classList.remove('hidden');
      }
      if (res.authUrl) {
        const link = el.connectAgentsList.querySelector(`[data-auth-url-link="${id}"]`);
        if (link) {
          link.dataset.openUrl = res.authUrl;
          link.classList.remove('hidden');
        }
      }
      showToast(
        res.needsCodeOption
          ? `Browser opened — sign in to ${res.provider}, and paste the code below if shown`
          : `Complete ${res.provider || id} sign-in in your browser — Relay will update automatically`
      );
      // Auto-poll onboarding status so the badge flips to Signed In as soon as browser OAuth finishes
      let ticks = 0;
      const poll = setInterval(async () => {
        ticks += 1;
        if (!el.connectDialog.open || ticks > 24) {
          clearInterval(poll);
          return;
        }
        try {
          const st = await api('/api/onboarding/status');
          const ag = st.agents?.find((x) => x.id === id);
          if (ag?.cliSignedIn) {
            clearInterval(poll);
            await renderConnectModal();
            await refreshAll();
            showToast(`${AGENT_META[id].short} signed in!`);
          }
        } catch {}
      }, 2500);
    } catch (err) {
      showToast(`Sign-in error: ${err.message}`);
    } finally {
      setTimeout(() => {
        loginBtn.disabled = false;
        loginBtn.textContent = origText;
      }, 2000);
    }
    return;
  }

  const submitCodeBtn = e.target.closest('[data-submit-auth-code]');
  if (submitCodeBtn) {
    const id = submitCodeBtn.dataset.submitAuthCode;
    const input = el.connectAgentsList.querySelector(`[data-auth-code-input="${id}"]`);
    const code = input?.value.trim();
    if (!code) return showToast('Paste the sign-in code from your browser first');
    submitCodeBtn.disabled = true;
    submitCodeBtn.textContent = 'Verifying...';
    try {
      const res = await api('/api/onboarding/submit-code', {
        method: 'POST',
        body: JSON.stringify({ agentId: id, code }),
      });
      if (res.signedIn) {
        showToast(`${AGENT_META[id].short} signed in!`);
        await renderConnectModal();
        await refreshAll();
      } else {
        showToast('Code submitted — click Refresh if status has not updated yet');
      }
    } catch (err) {
      showToast(`Sign-in failed: ${err.message}`);
    } finally {
      submitCodeBtn.disabled = false;
      submitCodeBtn.textContent = 'Complete Sign-In';
    }
    return;
  }

  const testBtn = e.target.closest('[data-save-test]');
  if (testBtn) {
    const id = testBtn.dataset.saveTest;
    const keyInput = el.connectAgentsList.querySelector(`[data-quick-key="${id}"]`);
    const keyVal = keyInput?.value.trim();
    testBtn.disabled = true;
    testBtn.textContent = '...';
    try {
      if (keyVal) {
        await api('/api/config', { method: 'PUT', body: JSON.stringify({ agents: { [id]: { apiKey: keyVal } } }) });
        keyInput.value = '';
      }
      const res = await api('/api/onboarding/test-agent', { method: 'POST', body: JSON.stringify({ agentId: id }) });
      showToast(`${AGENT_META[id].short}: ${res.message}`);
      await renderConnectModal();
      await refreshAll();
    } catch (err) {
      showToast(`Test failed: ${err.message}`);
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = id === 'gemini' ? 'Save & Test' : 'Test';
    }
  }
});

el.connectAgentsList?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const keyInput = e.target.closest('[data-quick-key]');
  if (keyInput) {
    e.preventDefault();
    const id = keyInput.dataset.quickKey;
    el.connectAgentsList.querySelector(`[data-save-test="${id}"]`)?.click();
  }
});

el.btnConsensus?.addEventListener('click', () => {
  state.consensusMode = !state.consensusMode;
  if (state.consensusMode) state.compareMode = false;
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
    state.selectedAgent = target;
    updateRoutingUi();
    await sendMessage(retryPrompt, [target]);
    return;
  }

  const synthBtn = e.target.closest('[data-synth-compare]');
  if (synthBtn) {
    const cmpId = synthBtn.dataset.synthCompare;
    const groupTurns = state.turns.filter((t) => t.metadata?.compareGroupId === cmpId);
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
  const res = await api(`/api/playbooks/${encodeURIComponent(del.dataset.deletePlaybook)}`, { method: 'DELETE' });
  state.playbooks = res.playbooks || state.playbooks;
  renderSettingsPlaybooks();
});

// --- Tier 1: Export, Diagnostics, DB Backup & Auto-Updater ---
function triggerDownload(url) {
  const a = document.createElement('a');
  a.href = url;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 200);
}

el.btnExportMd?.addEventListener('click', () => {
  if (!state.activeMissionId) return;
  triggerDownload(`/api/missions/${encodeURIComponent(state.activeMissionId)}/export`);
  showToast('Exported thread as Markdown');
});

el.btnBackupDb?.addEventListener('click', () => {
  triggerDownload('/api/backup/db');
  showToast('Downloading database backup');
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

async function checkUpdatesSilent(repoOverride = null, notifyAlways = false) {
  try {
    const q = repoOverride ? `?repo=${encodeURIComponent(repoOverride)}` : '';
    const res = await api(`/api/update/check${q}`);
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
    await checkUpdatesSilent(el.settingUpdateRepo?.value.trim() || null, true);
  } finally {
    el.btnCheckUpdates.disabled = false;
  }
});

el.updateBanner?.addEventListener('click', async () => {
  const upd = state.availableUpdate;
  if (!upd) return;
  if (upd.downloadUrl) {
    el.updateBanner.disabled = true;
    showToast(`Downloading v${upd.latestVersion}...`);
    try {
      await api('/api/update/install', {
        method: 'POST',
        body: JSON.stringify({ downloadUrl: upd.downloadUrl }),
      });
      showToast('Installing update — Relay will refresh shortly');
    } catch (err) {
      showToast(`Update failed: ${err.message}`);
      el.updateBanner.disabled = false;
    }
  } else if (upd.releaseUrl) {
    window.open(upd.releaseUrl, '_blank', 'noopener');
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

// Boot with smooth splash reveal + first-run onboarding check + silent update check
refreshAll()
  .then(async () => {
    if (state.status?.config?.updateRepo) {
      checkUpdatesSilent(null, false);
    }
    try {
      const ob = await api('/api/onboarding/status');
      if (!ob.anyReady && !localStorage.getItem('relay-onboarding-seen')) {
        localStorage.setItem('relay-onboarding-seen', '1');
        setTimeout(() => openConnectModal(), 700);
      }
    } catch {
      // ignore
    }
  })
  .catch((err) => showToast(`Failed to connect: ${err.message}`))
  .finally(() => {
    requestAnimationFrame(() => {
      starfield.recenter?.();
      setTimeout(() => {
        el.splashVeil?.classList.add('done');
        setTimeout(() => el.splashVeil?.remove(), 620);
      }, 280);
    });
  });
