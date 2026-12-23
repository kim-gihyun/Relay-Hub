// Relay Web Bridge popup. All Relay calls go through background.js; all text from the
// server (thread titles etc.) is inserted with textContent / DOM APIs only.
const $ = (id) => document.getElementById(id);
const connEl = $('conn');
const connHint = $('conn-hint');
const pairInput = $('pair-code');
const pairState = $('pair-state');
const selectEl = $('mission-select');
const msgEl = $('msg');
const autoIndexEl = $('opt-autoindex');
const remoteEl = $('opt-remote');
const PAIRING_PATTERN = /^[a-f0-9]{48,128}$/;

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError || !resp) return resolve({ ok: false, error: 'extension_unavailable' });
        resolve(resp);
      });
    } catch {
      resolve({ ok: false, error: 'extension_unavailable' });
    }
  });
}

function errorText(resp) {
  if (resp.error === 'pairing_required') return 'Not paired: paste the code from Relay → Connect Agents.';
  if (resp.error === 'offline') return 'Relay Hub is not running.';
  return `Relay error (${resp.status || resp.error}).`;
}

function setConn(text, cls, hint) {
  connEl.textContent = text;
  connEl.className = cls || '';
  connHint.textContent = hint || '';
}

function fillMissions(missions, selectedId) {
  selectEl.replaceChildren();
  const latest = document.createElement('option');
  latest.value = '';
  latest.textContent = 'Latest thread';
  selectEl.append(latest);
  for (const m of Array.isArray(missions) ? missions : []) {
    if (!m || typeof m.id !== 'string') continue;
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = `${String(m.title || 'Untitled').slice(0, 80)} (${Number(m.turn_count) || 0})`;
    selectEl.append(opt);
  }
  if (selectedId && [...selectEl.options].some((o) => o.value === selectedId)) selectEl.value = selectedId;
}

async function refresh() {
  const stored = await chrome.storage.local.get({
    pairingCode: '',
    autoIndex: false,
    remoteJobs: false,
    selectedMissionId: '',
  });
  autoIndexEl.checked = stored.autoIndex === true;
  remoteEl.checked = stored.remoteJobs === true;

  const st = await send({ type: 'relay:status' });
  const hasCode = Boolean(stored.pairingCode);
  if (st.state === 'connected') {
    pairState.textContent = 'Paired ✓';
    pairInput.placeholder = 'Paired (paste a new code to replace)';
    fillMissions(st.data?.missions, stored.selectedMissionId);
    const current =
      (st.data?.missions || []).find((m) => m.id === stored.selectedMissionId) || st.data?.activeMission || null;
    setConn(
      'Connected',
      'ok',
      current ? `Thread: ${String(current.title || 'Untitled').slice(0, 80)}` : 'No threads yet.'
    );
  } else if (st.state === 'pairing') {
    pairState.textContent = hasCode
      ? 'Not paired: this code was not accepted. Copy it again from Relay → Connect Agents.'
      : 'Not paired — paste the code from Relay → Connect Agents.';
    pairInput.placeholder = 'Paste pairing code';
    fillMissions([], '');
    setConn('Pairing needed', 'warn', 'Relay Hub is running but this extension is not paired yet.');
  } else {
    pairState.textContent = hasCode ? 'Code saved.' : 'Not paired — paste the code from Relay → Connect Agents.';
    pairInput.placeholder = hasCode ? 'Code saved (paste a new code to replace)' : 'Paste pairing code';
    fillMissions([], '');
    setConn('Relay Hub is not running', 'warn', 'Start Relay Hub on this computer, then reopen this popup.');
  }
}

$('pair-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const code = pairInput.value.trim().toLowerCase();
  if (!PAIRING_PATTERN.test(code)) {
    pairState.textContent = 'That does not look like a pairing code (48 letters a-f and digits).';
    pairInput.focus();
    return;
  }
  await chrome.storage.local.set({ pairingCode: code });
  pairInput.value = '';
  pairState.textContent = 'Saved. Checking...';
  await refresh();
});

$('pair-show').addEventListener('change', (ev) => {
  pairInput.type = ev.target.checked ? 'text' : 'password';
});

autoIndexEl.addEventListener('change', () => chrome.storage.local.set({ autoIndex: autoIndexEl.checked }));
remoteEl.addEventListener('change', () => chrome.storage.local.set({ remoteJobs: remoteEl.checked }));
selectEl.addEventListener('change', () => chrome.storage.local.set({ selectedMissionId: selectEl.value }));

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

function sendToTab(tabId, msg) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, msg, (resp) => {
        if (chrome.runtime.lastError) return resolve(null);
        resolve(resp || null);
      });
    } catch {
      resolve(null);
    }
  });
}

const NOT_A_CHAT = 'Open a ChatGPT, Claude or Gemini chat in this tab (reload it if it was open before the extension).';

$('btn-sync').addEventListener('click', async () => {
  msgEl.textContent = 'Sending...';
  const tabId = await activeTabId();
  const resp = tabId === null ? null : await sendToTab(tabId, { type: 'RELAY_SYNC', missionId: selectEl.value || null });
  msgEl.textContent = resp ? resp.message : NOT_A_CHAT;
  if (resp?.ok) refresh();
});

$('btn-inject').addEventListener('click', async () => {
  msgEl.textContent = 'Loading handoff...';
  const q = new URLSearchParams({ to: 'web-ai' });
  if (selectEl.value) q.set('missionId', selectEl.value);
  const resp = await send({ type: 'relay:request', path: `/api/bridge/handoff?${q.toString()}`, method: 'GET' });
  if (!resp.ok || !resp.data?.markdown) {
    msgEl.textContent = resp.ok ? 'No handoff available.' : `Handoff failed: ${errorText(resp)}`;
    return;
  }
  const { markdown, approxTokens } = resp.data;
  const tabId = await activeTabId();
  const injected = tabId === null ? null : await sendToTab(tabId, { type: 'RELAY_INJECT', text: markdown });
  if (injected?.outcome === 'ok') {
    msgEl.textContent = `Inserted handoff (~${approxTokens} tokens) into the message box.`;
    return;
  }
  try {
    await navigator.clipboard.writeText(markdown);
    msgEl.textContent =
      injected?.outcome === 'draft'
        ? 'Your draft was kept; handoff copied to the clipboard instead.'
        : 'Handoff copied to the clipboard.';
  } catch {
    msgEl.textContent = 'Could not insert or copy the handoff.';
  }
});

refresh().catch(() => setConn('Relay Hub is not running', 'warn', ''));
