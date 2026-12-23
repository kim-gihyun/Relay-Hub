(() => {
  // All Relay calls go through the extension's background service worker (background.js).
  // This content script never contacts 127.0.0.1 itself.
  const TAB_ID = `tab_${Math.random().toString(36).slice(2, 10)}`;
  const TICK_MS = 4000;
  const SETTINGS_DEFAULTS = { autoIndex: false, remoteJobs: false, selectedMissionId: '' };

  let settings = { ...SETTINGS_DEFAULTS };
  let lastAutoSyncSig = '';
  let runningJob = false;
  let tickTimer = null;
  let ticking = false;
  let dead = false; // extension reloaded / uninstalled: stop everything quietly

  function detectPlatform() {
    const h = location.hostname;
    if (h === 'chatgpt.com' || h.endsWith('.chatgpt.com')) return 'chatgpt';
    if (h === 'claude.ai' || h.endsWith('.claude.ai')) return 'claude';
    if (h === 'gemini.google.com') return 'gemini';
    return null;
  }

  const platform = detectPlatform();
  if (!platform) return;

  function contextAlive() {
    try {
      return !dead && Boolean(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function shutdown() {
    dead = true;
    if (tickTimer) clearTimeout(tickTimer);
    tickTimer = null;
    document.removeEventListener('visibilitychange', onVisibility);
  }

  /** Send a message to the worker; never throws. */
  function sendToWorker(msg) {
    return new Promise((resolve) => {
      if (!contextAlive()) {
        shutdown();
        return resolve({ ok: false, status: 0, error: 'extension_unavailable' });
      }
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError || !resp) {
            return resolve({ ok: false, status: 0, error: 'extension_unavailable' });
          }
          resolve(resp);
        });
      } catch {
        shutdown();
        resolve({ ok: false, status: 0, error: 'extension_unavailable' });
      }
    });
  }

  const relay = (path, method = 'GET', body = undefined) =>
    sendToWorker({ type: 'relay:request', path, method, body });

  function errorText(resp) {
    if (resp.error === 'pairing_required') return 'Pair the extension first (Relay popup)';
    if (resp.error === 'offline') return 'Relay Hub is not running';
    if (resp.error === 'extension_unavailable') return 'Reload this page';
    return `Relay error (${resp.status || resp.error})`;
  }

  function extractConversation() {
    const turns = [];
    if (platform === 'chatgpt') {
      document.querySelectorAll('[data-message-author-role]').forEach((node) => {
        const role = node.getAttribute('data-message-author-role') === 'user' ? 'user' : 'assistant';
        const text = (node.innerText || '').trim();
        if (text) turns.push({ role, content: text });
      });
    } else if (platform === 'claude') {
      const nodes = [
        ...document.querySelectorAll('[data-testid="user-message"], .font-claude-message, [data-is-streaming]'),
      ];
      // [data-is-streaming] wraps .font-claude-message: keep only the innermost match so a
      // reply is not counted twice.
      nodes
        .filter((n) => !nodes.some((m) => m !== n && n.contains(m)))
        .forEach((node) => {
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
    // No fallback to the page's main text: if no conversation turns are found, nothing is sent.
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

  function composerText(el) {
    if (!el) return '';
    return String(el.tagName === 'TEXTAREA' ? el.value : el.innerText || '').trim();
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

  /**
   * Put text into an EMPTY composer. Returns 'ok', 'no_composer' or 'draft' (the user has
   * text in the box, which is never overwritten).
   */
  function injectTextIntoComposer(text) {
    const el = findComposerInput();
    if (!el) return 'no_composer';
    if (composerText(el)) return 'draft';
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    }
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }
    if (!inserted || !composerText(el)) {
      el.textContent = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return 'ok';
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitForSendButton(timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const btn = findSendButton();
      if (btn) return btn;
      await sleep(250);
    }
    return null;
  }

  async function runLiveJobInTab(job) {
    const beforeTurns = extractConversation();
    const beforeAssistants = beforeTurns.filter((t) => t.role === 'assistant');
    const beforeAssistantCount = beforeAssistants.length;
    const beforeLastText = beforeAssistants.slice(-1)[0]?.content || '';

    const injected = injectTextIntoComposer(String(job.prompt || ''));
    if (injected === 'no_composer') throw new Error(`Could not find the ${platform} message box.`);
    if (injected === 'draft') throw new Error(`The ${platform} message box has an unsent draft; not overwriting it.`);

    const sendBtn = await waitForSendButton(4000);
    if (!sendBtn) throw new Error(`Could not find the ${platform} Send button.`);
    sendBtn.click();

    const startedBy = Date.now() + 60000; // a reply must start within 60 s
    const deadline = Date.now() + 140000; // server gives up after 180 s
    let latestText = '';
    let stableTicks = 0;
    await sleep(1800);

    while (Date.now() < deadline) {
      await sleep(900);
      const assistants = extractConversation().filter((t) => t.role === 'assistant');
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
      } else if (!isStreaming && Date.now() > startedBy) {
        throw new Error(`No reply started in the ${platform} tab.`);
      }
    }

    if (latestText) return latestText;
    throw new Error(`Timed out capturing reply from ${platform}.`);
  }

  // ---------- on-page UI (built with DOM APIs only) ----------
  let dot = null;
  let statusEl = null;
  let noticeEl = null;
  let statusTimer = null;

  function makeButton(label, title) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'rh-btn';
    // The visible word is the button's name, so voice control and screen readers use the same
    // word that is on screen. The longer explanation is its tooltip and description.
    b.textContent = label;
    b.title = title;
    return b;
  }

  function showMsg(msg) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.style.display = 'inline';
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusEl.style.display = 'none';
    }, 3200);
  }

  function setOnline(online) {
    if (!dot) return;
    dot.classList.toggle('offline', !online);
    // The state is also given in words, not by the dot's colour alone.
    const label = online ? 'Relay Hub: connected' : 'Relay Hub: not connected';
    dot.title = label;
    dot.setAttribute('aria-label', label);
  }

  function showNotice(on) {
    if (!noticeEl) return;
    noticeEl.textContent = on ? 'Relay Hub is typing and sending a prompt in this tab...' : '';
    noticeEl.style.display = on ? 'block' : 'none';
  }

  function mountDock() {
    if (document.getElementById('relay-hub-bridge-dock')) return;
    const dock = document.createElement('div');
    dock.id = 'relay-hub-bridge-dock';

    dot = document.createElement('span');
    dot.className = 'rh-dot offline';
    dot.setAttribute('role', 'img');
    dot.title = 'Relay Hub: not connected';
    dot.setAttribute('aria-label', 'Relay Hub: not connected');
    const syncBtn = makeButton('Sync', 'Send this chat to Relay Hub');
    const injectBtn = makeButton('Handoff', 'Insert the latest Relay handoff into the message box');
    statusEl = document.createElement('span');
    statusEl.className = 'rh-status';
    statusEl.setAttribute('role', 'status');
    statusEl.style.display = 'none';
    dock.append(dot, syncBtn, injectBtn, statusEl);

    noticeEl = document.createElement('div');
    noticeEl.id = 'relay-hub-bridge-notice';
    noticeEl.setAttribute('role', 'status');
    noticeEl.style.display = 'none';

    document.body.append(dock, noticeEl);

    syncBtn.addEventListener('click', async () => {
      const result = await manualSync();
      showMsg(result.message);
    });

    injectBtn.addEventListener('click', async () => {
      const q = new URLSearchParams({ to: `${platform}-web` });
      if (settings.selectedMissionId) q.set('missionId', settings.selectedMissionId);
      const resp = await relay(`/api/bridge/handoff?${q.toString()}`);
      if (!resp.ok || !resp.data?.markdown) {
        setOnline(false);
        return showMsg(resp.ok ? 'No handoff available' : errorText(resp));
      }
      setOnline(true);
      const outcome = injectTextIntoComposer(resp.data.markdown);
      if (outcome === 'ok') return showMsg(`Inserted handoff (~${resp.data.approxTokens} tok)`);
      try {
        await navigator.clipboard.writeText(resp.data.markdown);
        showMsg(outcome === 'draft' ? 'Draft kept; handoff copied to clipboard' : 'Handoff copied to clipboard');
      } catch {
        showMsg('Could not insert or copy the handoff');
      }
    });
  }

  async function manualSync(missionId) {
    const turns = extractConversation();
    if (!turns.length) {
      return { ok: false, message: 'No chat messages found on this page; nothing was sent.' };
    }
    const resp = await relay('/api/bridge/ingest', 'POST', {
      sourcePlatform: platform,
      title: document.title || `${platform} chat`,
      url: location.href,
      missionId: missionId || settings.selectedMissionId || null,
      turns,
    });
    setOnline(resp.ok);
    if (!resp.ok) return { ok: false, message: errorText(resp) };
    return {
      ok: true,
      message: `Sent ${resp.data?.syncedTurns || turns.length} messages to "${resp.data?.missionTitle || 'Relay'}"`,
    };
  }

  // ---------- background loop (only when the user opted in and the tab is visible) ----------
  function loopWanted() {
    return contextAlive() && (settings.autoIndex || settings.remoteJobs) && document.visibilityState === 'visible';
  }

  function scheduleTick(delay = TICK_MS) {
    if (tickTimer) clearTimeout(tickTimer);
    tickTimer = null;
    if (loopWanted()) tickTimer = setTimeout(tick, delay);
  }

  async function tick() {
    tickTimer = null;
    if (ticking || !loopWanted()) return;
    ticking = true;
    try {
      if (settings.remoteJobs) {
        const hb = await relay('/api/bridge/heartbeat', 'POST', {
          platform,
          tabId: TAB_ID,
          title: document.title || `${platform} chat`,
          url: location.href,
        });
        setOnline(hb.ok);
        if (hb.ok) await maybeClaimJob();
      }
      if (settings.autoIndex && contextAlive()) {
        const turns = extractConversation();
        const sig = `${location.href}|${turns.length}|${(turns.slice(-1)[0]?.content || '').slice(-80)}`;
        if (turns.length >= 2 && sig !== lastAutoSyncSig) {
          const resp = await relay('/api/bridge/index-session', 'POST', {
            sourcePlatform: platform,
            title: document.title || `${platform} chat`,
            url: location.href,
            turns,
          });
          setOnline(resp.ok);
          if (resp.ok) lastAutoSyncSig = sig;
        }
      }
    } finally {
      ticking = false;
      scheduleTick();
    }
  }

  async function maybeClaimJob() {
    if (runningJob || !settings.remoteJobs || document.visibilityState !== 'visible') return;
    const composer = findComposerInput();
    // Never take a job while the user is typing something; try again on a later tick.
    if (!composer || composerText(composer)) return;
    const jr = await relay('/api/bridge/jobs/next', 'POST', { platform });
    const job = jr.ok ? jr.data?.job : null;
    if (!job || !job.id) return;
    runningJob = true;
    showNotice(true);
    // Not awaited: heartbeats keep running while the reply is generated.
    (async () => {
      const completePath = `/api/bridge/jobs/${encodeURIComponent(job.id)}/complete`;
      try {
        const reply = await runLiveJobInTab(job);
        await relay(completePath, 'POST', { text: reply });
        showMsg('Reply sent to Relay');
      } catch (err) {
        await relay(completePath, 'POST', { error: String(err?.message || err).slice(0, 400) });
        showMsg('Relay prompt failed');
      } finally {
        runningJob = false;
        showNotice(false);
      }
    })();
  }

  function onVisibility() {
    scheduleTick(document.visibilityState === 'visible' ? 500 : TICK_MS);
  }

  function applySettings(next) {
    const merged = { ...SETTINGS_DEFAULTS, ...settings, ...next };
    settings = {
      autoIndex: merged.autoIndex === true,
      remoteJobs: merged.remoteJobs === true,
      selectedMissionId: String(merged.selectedMissionId || ''),
    };
    scheduleTick(500);
  }

  // ---------- messages from the popup ----------
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
      if (msg?.type === 'RELAY_SYNC') {
        manualSync(msg.missionId).then(sendResponse);
        return true;
      }
      if (msg?.type === 'RELAY_INJECT' && typeof msg.text === 'string' && msg.text) {
        sendResponse({ outcome: injectTextIntoComposer(msg.text) });
        return false;
      }
      return false;
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !contextAlive()) return;
      const next = {};
      for (const key of Object.keys(SETTINGS_DEFAULTS)) {
        if (changes[key]) next[key] = changes[key].newValue ?? SETTINGS_DEFAULTS[key];
      }
      if (Object.keys(next).length) applySettings(next);
    });

    chrome.storage.local.get(SETTINGS_DEFAULTS, (stored) => {
      if (chrome.runtime.lastError) return;
      applySettings({
        autoIndex: stored.autoIndex === true,
        remoteJobs: stored.remoteJobs === true,
        selectedMissionId: String(stored.selectedMissionId || ''),
      });
    });
  } catch {
    shutdown();
    return;
  }

  document.addEventListener('visibilitychange', onVisibility);
  mountDock();
  sendToWorker({ type: 'relay:status' }).then((st) => setOnline(st && st.state === 'connected'));
})();
