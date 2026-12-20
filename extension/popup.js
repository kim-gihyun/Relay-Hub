const PORTS = [4318, 4319, 4320, 4321, 4322];
let relayBase = 'http://127.0.0.1:4318';
const connEl = document.getElementById('conn');
const selectEl = document.getElementById('mission-select');
const msgEl = document.getElementById('msg');

async function resolveBase() {
  for (const p of PORTS) {
    const base = `http://127.0.0.1:${p}`;
    try {
      const r = await fetch(`${base}/api/bridge/status`);
      if (r.ok) {
        relayBase = base;
        return { base, data: await r.json() };
      }
    } catch {}
  }
  return null;
}

async function loadStatus() {
  try {
    const found = await resolveBase();
    if (!found) throw new Error('offline');
    const data = found.data;
    const tabs = (data.liveWebTabs || []).map((t) => t.platform).filter((v, i, a) => a.indexOf(v) === i);
    connEl.textContent = tabs.length ? `Live (${tabs.join(', ')})` : 'Connected';
    connEl.classList.add('ok');
    const saved = await chrome.storage.local.get(['selectedMissionId']);
    selectEl.innerHTML = (data.missions || [])
      .map((m) => `<option value="${m.id}">${m.title} (${m.turn_count || 0})</option>`)
      .join('');
    if (saved.selectedMissionId) {
      selectEl.value = saved.selectedMissionId;
    }
  } catch {
    connEl.textContent = 'Offline';
    connEl.classList.remove('ok');
    msgEl.textContent = 'Open RelayHub.exe on your PC to connect.';
  }
}

selectEl.addEventListener('change', () => {
  chrome.storage.local.set({ selectedMissionId: selectEl.value });
});

document.getElementById('btn-sync').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    const extracted = await chrome.tabs.sendMessage(tab.id, { type: 'RELAY_EXTRACT' });
    const res = await fetch(`${relayBase}/api/bridge/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...extracted, missionId: selectEl.value || null }),
    });
    const data = await res.json();
    msgEl.textContent = `Synced ${data.syncedTurns || 1} turns into "${data.missionTitle}"`;
  } catch (err) {
    msgEl.textContent = `Sync failed: ${err.message}`;
  }
});

document.getElementById('btn-inject').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const q = new URLSearchParams({ to: 'web-ai' });
  if (selectEl.value) q.set('missionId', selectEl.value);
  try {
    const res = await fetch(`${relayBase}/api/bridge/handoff?${q.toString()}`);
    const data = await res.json();
    let injected = false;
    if (tab?.id) {
      try {
        const resp = await chrome.tabs.sendMessage(tab.id, { type: 'RELAY_INJECT', text: data.markdown });
        injected = Boolean(resp?.injected);
      } catch {
        injected = false;
      }
    }
    if (!injected) {
      await navigator.clipboard.writeText(data.markdown);
      msgEl.textContent = `Copied handoff (~${data.approxTokens} tok) to clipboard.`;
    } else {
      msgEl.textContent = `Injected handoff (~${data.approxTokens} tok) into chat.`;
    }
  } catch (err) {
    msgEl.textContent = `Handoff failed: ${err.message}`;
  }
});

loadStatus();
