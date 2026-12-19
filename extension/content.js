(() => {
  const RELAY_BASE = 'http://127.0.0.1:4318';

  function detectPlatform() {
    const h = location.hostname;
    if (h.includes('chatgpt.com')) return 'chatgpt';
    if (h.includes('claude.ai')) return 'claude';
    if (h.includes('gemini.google.com')) return 'gemini';
    return 'web';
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
    } else if (platform === 'perplexity') {
      document.querySelectorAll('h1, .prose').forEach((node) => {
        const role = node.tagName === 'H1' ? 'user' : 'assistant';
        const text = (node.innerText || '').trim();
        if (text) turns.push({ role, content: text });
      });
    }

    // Generic fallback if platform DOM changed
    if (turns.length === 0) {
      const main = document.querySelector('main') || document.body;
      const text = (main.innerText || '').trim().slice(0, 6000);
      if (text) turns.push({ role: 'assistant', content: text });
    }
    return turns.slice(-20);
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
      document.execCommand('insertText', false, text);
      return true;
    } catch {
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
  }

  function mountDock() {
    if (document.getElementById('relay-hub-bridge-dock')) return;
    const platform = detectPlatform();
    const dock = document.createElement('div');
    dock.id = 'relay-hub-bridge-dock';
    dock.innerHTML = `
      <span class="rh-dot offline" title="Relay Hub status"></span>
      <button type="button" class="rh-btn" id="rh-sync-btn" title="Send this web chat to Relay Hub">Sync to Relay</button>
      <button type="button" class="rh-btn" id="rh-inject-btn" title="Inject latest Relay Handoff Packet">Inject Handoff</button>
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

    const checkHealth = async () => {
      try {
        const res = await fetch(`${RELAY_BASE}/api/bridge/status`);
        dot.classList.toggle('offline', !res.ok);
      } catch {
        dot.classList.add('offline');
      }
    };
    checkHealth();
    setInterval(checkHealth, 15000);

    dock.querySelector('#rh-sync-btn').addEventListener('click', async () => {
      const turns = extractConversation(platform);
      const saved = await chrome.storage.local.get(['selectedMissionId']);
      try {
        const res = await fetch(`${RELAY_BASE}/api/bridge/ingest`, {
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
      const saved = await chrome.storage.local.get(['selectedMissionId']);
      const q = new URLSearchParams({ to: `${platform}-web` });
      if (saved.selectedMissionId) q.set('missionId', saved.selectedMissionId);
      try {
        const res = await fetch(`${RELAY_BASE}/api/bridge/handoff?${q.toString()}`);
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
