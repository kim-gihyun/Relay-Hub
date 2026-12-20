(() => {
  const PORTS = [4318, 4319, 4320, 4321, 4322];
  let activeBase = 'http://127.0.0.1:4318';
  const TAB_ID = `tab_${Math.random().toString(36).slice(2, 10)}`;
  let lastAutoSyncSig = '';
  let runningJob = false;

  function detectPlatform() {
    const h = location.hostname;
    if (h.includes('chatgpt.com')) return 'chatgpt';
    if (h.includes('claude.ai')) return 'claude';
    if (h.includes('gemini.google.com')) return 'gemini';
    return 'web';
  }

  async function resolveRelayBase() {
    try {
      const r = await fetch(`${activeBase}/api/bridge/status`);
      if (r.ok) return activeBase;
    } catch {}
    for (const p of PORTS) {
      const base = `http://127.0.0.1:${p}`;
      if (base === activeBase) continue;
      try {
        const r = await fetch(`${base}/api/bridge/status`);
        if (r.ok) {
          activeBase = base;
          return activeBase;
        }
      } catch {}
    }
    return null;
  }

  function extractConversation(platform) {
    const turns = [];
    if (platform === 'chatgpt') {
      document.querySelectorAll('[data-message-author-role]').forEach((node) => {
        const role = node.getAttribute('data-message-author-role') === 'user' ? 'user' : 'assistant';
        const text = (node.innerText || '').trim();
        if (text) turns.push({ role, content: text });
      });
    } else if (platform === 'claude') {
      document.querySelectorAll('[data-testid="user-message"], .font-claude-message, [data-is-streaming]').forEach((node) => {
        const isUser = node.getAttribute('data-testid') === 'user-message';
        const text = (node.innerText || '').trim();
        if (text) turns.push({ role: isUser ? 'user' : 'assistant', content: text });
      });
    } else if (platform === 'gemini') {
      document.querySelectorAll('user-query, model-response').forEach((node) => {
        const role = node.tagName.toLowerCase() === 'user-query' ? 'user' : 'assistant';
        const text = (node.innerText || '').trim();
        if (text) turns.push({ role, content: text });
      });
    }

    if (turns.length === 0) {
      const main = document.querySelector('main') || document.body;
      const text = (main.innerText || '').trim().slice(0, 6000);
      if (text) turns.push({ role: 'assistant', content: text });
    }
    return turns.slice(-24);
  }

  function findComposerInput() {
    const selectors = [
      '#prompt-textarea',
      'div[contenteditable="true"][role="textbox"]',
      'div.ProseMirror[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      'textarea',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) return el;
    }
    return null;
  }

  function findSendButton() {
    const selectors = [
      'button[data-testid="send-button"]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Submit" i]',
      'button.send-button',
      'form button[type="submit"]',
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && !btn.disabled && btn.offsetParent !== null) return btn;
    }
    return null;
  }

  function injectTextIntoComposer(text) {
    const el = findComposerInput();
    if (!el) return false;
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    try {
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, text);
      return true;
    } catch {
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function runLiveJobInTab(platform, job, showMsg) {
    const beforeTurns = extractConversation(platform);
    const beforeAssistantCount = beforeTurns.filter((t) => t.role === 'assistant').length;
    const beforeLastText = beforeTurns.filter((t) => t.role === 'assistant').slice(-1)[0]?.content || '';

    const injected = injectTextIntoComposer(job.prompt);
    if (!injected) {
      throw new Error(`Could not find composer input on ${platform}.`);
    }
    showMsg('Relay dispatched prompt...');
    await sleep(350);

    const sendBtn = findSendButton();
    if (sendBtn) {
      sendBtn.click();
    } else {
      const el = findComposerInput();
      el?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    }

    // Wait for assistant reply to start and stabilize
    const deadline = Date.now() + 140000;
    let latestText = '';
    let stableTicks = 0;
    await sleep(1800);

    while (Date.now() < deadline) {
      await sleep(900);
      const nowTurns = extractConversation(platform);
      const assistants = nowTurns.filter((t) => t.role === 'assistant');
      const curLast = assistants.slice(-1)[0]?.content || '';
      const hasNew = assistants.length > beforeAssistantCount || (curLast && curLast !== beforeLastText);
      const isStreaming = Boolean(
        document.querySelector('[data-is-streaming="true"], button[aria-label*="Stop" i], button[data-testid="stop-button"]')
      );

      if (hasNew && curLast) {
        if (curLast === latestText && !isStreaming) {
          stableTicks += 1;
          if (stableTicks >= 3) return curLast;
        } else {
          latestText = curLast;
          stableTicks = 0;
        }
      }
    }

    if (latestText) return latestText;
    throw new Error(`Timed out capturing reply from ${platform}.`);
  }

  function mountDock() {
    if (document.getElementById('relay-hub-bridge-dock')) return;
    const platform = detectPlatform();
    const dock = document.createElement('div');
    dock.id = 'relay-hub-bridge-dock';
    dock.innerHTML = `
      <span class="rh-dot offline" title="Relay Hub Live Bridge"></span>
      <button type="button" class="rh-btn" id="rh-sync-btn" title="Send this web chat to Relay Hub">Sync</button>
      <button type="button" class="rh-btn" id="rh-inject-btn" title="Inject latest Relay Handoff Packet">Handoff</button>
      <span class="rh-status" id="rh-status" style="display:none"></span>
    `;
    document.body.appendChild(dock);

    const dot = dock.querySelector('.rh-dot');
    const statusEl = dock.querySelector('#rh-status');
    const showMsg = (msg) => {
      statusEl.textContent = msg;
      statusEl.style.display = 'inline';
      setTimeout(() => {
        statusEl.style.display = 'none';
      }, 3200);
    };

    const heartbeatAndPoll = async () => {
      const base = await resolveRelayBase();
      if (!base) {
        dot.classList.add('offline');
        return;
      }
      dot.classList.remove('offline');

      try {
        await fetch(`${base}/api/bridge/heartbeat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            platform,
            tabId: TAB_ID,
            title: document.title || `${platform} chat`,
            url: location.href,
          }),
        });
      } catch {
        dot.classList.add('offline');
        return;
      }

      // Passive auto-index of this web conversation so CLI agents & Relay Hub can search/continue it
      try {
        const turns = extractConversation(platform);
        const sig = `${location.href}|${turns.length}|${(turns.slice(-1)[0]?.content || '').slice(-80)}`;
        if (turns.length >= 2 && sig !== lastAutoSyncSig) {
          lastAutoSyncSig = sig;
          await fetch(`${base}/api/bridge/index-session`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sourcePlatform: platform,
              title: document.title || `${platform} chat`,
              url: location.href,
              turns,
            }),
          });
        }
      } catch {}

      // Check if Relay Hub dispatched a live prompt to this web tab (Free or Paid!)
      if (!runningJob) {
        try {
          const jr = await fetch(`${base}/api/bridge/jobs/next?platform=${encodeURIComponent(platform)}`);
          if (jr.ok) {
            const jdata = await jr.json();
            if (jdata?.job) {
              runningJob = true;
              try {
                const reply = await runLiveJobInTab(platform, jdata.job, showMsg);
                await fetch(`${base}/api/bridge/jobs/${encodeURIComponent(jdata.job.id)}/complete`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ text: reply }),
                });
                showMsg('Reply sent to Relay');
              } catch (err) {
                await fetch(`${base}/api/bridge/jobs/${encodeURIComponent(jdata.job.id)}/complete`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ error: err.message }),
                });
                showMsg('Dispatch failed');
              } finally {
                runningJob = false;
              }
            }
          }
        } catch {}
      }
    };

    heartbeatAndPoll();
    setInterval(heartbeatAndPoll, 4000);

    dock.querySelector('#rh-sync-btn').addEventListener('click', async () => {
      const base = await resolveRelayBase();
      if (!base) return showMsg('Start RelayHub.exe first');
      const turns = extractConversation(platform);
      const saved = await chrome.storage.local.get(['selectedMissionId']);
      try {
        const res = await fetch(`${base}/api/bridge/ingest`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sourcePlatform: platform,
            title: document.title || `${platform} chat`,
            url: location.href,
            missionId: saved.selectedMissionId || null,
            turns,
          }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dot.classList.remove('offline');
        showMsg(`Synced ${data.syncedTurns || 1} turns`);
      } catch {
        dot.classList.add('offline');
        showMsg('Start RelayHub.exe first');
      }
    });

    dock.querySelector('#rh-inject-btn').addEventListener('click', async () => {
      const base = await resolveRelayBase();
      if (!base) return showMsg('Start RelayHub.exe first');
      const saved = await chrome.storage.local.get(['selectedMissionId']);
      const q = new URLSearchParams({ to: `${platform}-web` });
      if (saved.selectedMissionId) q.set('missionId', saved.selectedMissionId);
      try {
        const res = await fetch(`${base}/api/bridge/handoff?${q.toString()}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dot.classList.remove('offline');
        const injected = injectTextIntoComposer(data.markdown);
        if (injected) {
          showMsg(`Injected (~${data.approxTokens} tok)`);
        } else {
          await navigator.clipboard.writeText(data.markdown);
          showMsg('Copied handoff to clipboard');
        }
      } catch {
        dot.classList.add('offline');
        showMsg('Start RelayHub.exe first');
      }
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'RELAY_EXTRACT') {
      const platform = detectPlatform();
      sendResponse({
        sourcePlatform: platform,
        title: document.title,
        url: location.href,
        turns: extractConversation(platform),
      });
    } else if (msg?.type === 'RELAY_INJECT' && msg.text) {
      const ok = injectTextIntoComposer(msg.text);
      sendResponse({ injected: ok });
    }
    return true;
  });

  mountDock();
})();
