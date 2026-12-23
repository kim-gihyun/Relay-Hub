// Web chats as destinations: ChatGPT, Claude, Claude Cowork and Gemini.
// With a tab connected through the extension Relay sends and reads the answer itself; without
// one it is two pastes: the brief into the chat, the answer back into the thread.

import { COPY_KEYS } from './platform.js';
import { escapeHtml } from './markdown.js';

export const WEB_CHATS = [
  { id: 'chatgpt', label: 'ChatGPT', dot: 'dot-codex', tab: 'chatgpt', opens: true },
  { id: 'claude', label: 'Claude chat', dot: 'dot-claude', tab: 'claude', opens: true },
  { id: 'cowork', label: 'Claude Cowork', dot: 'dot-claude', tab: null, opens: false },
  { id: 'gemini', label: 'Gemini chat', dot: 'dot-gemini', tab: 'gemini', opens: true },
];

const $ = (id) => document.getElementById(id);

export function initSendTo({ api, state, openExternalUrl, showToast, addTurn, rejoinRun, onSent }) {
  const dom = {
    list: $('webchat-popover-list'),
    dialog: $('sendto-dialog'),
    form: $('sendto-form'),
    title: $('sendto-title'),
    lede: $('sendto-lede'),
    label: $('sendto-label'),
    text: $('sendto-text'),
    preview: $('sendto-preview'),
    previewSummary: $('sendto-preview-summary'),
    previewText: $('sendto-preview-text'),
    alt: $('btn-sendto-alt'),
    ok: $('btn-sendto-ok'),
  };
  let open = null; // { chat, reply, viaTab, missionId }

  const connected = (chat) =>
    Boolean(chat.tab) && (state.status?.liveWebTabs || []).some((t) => t.platform === chat.tab);

  function renderList() {
    dom.list.innerHTML = WEB_CHATS.map(
      (chat) => `
      <button type="button" class="popover-item" data-send-to="${chat.id}">
        <span class="popover-item-main">
          <span class="popover-item-title"><span class="dot ${chat.dot}" aria-hidden="true"></span>${chat.label}</span>
          <span class="popover-item-sub">${connected(chat) ? 'Tab connected: sent for you' : 'Copy and paste'}</span>
        </span>
      </button>`
    ).join('');
  }

  const path = (action) => `/api/missions/${encodeURIComponent(open.missionId)}/web-chat/${open.chat.id}/${action}`;
  const post = (action, body) => api(path(action), { method: 'POST', body: JSON.stringify(body) });

  function show(chatId, { reply = false, request = '' } = {}) {
    const chat = WEB_CHATS.find((c) => c.id === chatId);
    if (!chat || !state.activeMissionId) return;
    const viaTab = !reply && connected(chat);
    open = { chat, reply, viaTab, missionId: state.activeMissionId };
    dom.title.textContent = reply ? `Answer from ${chat.label}` : `Send to ${chat.label}`;
    dom.lede.textContent = reply
      ? `Copy the answer in ${chat.label} and paste it here. Every AI in this thread can then build on it.`
      : viaTab
        ? `Relay sends this conversation to your open ${chat.label} tab and brings the answer back.`
        : `Relay copies this conversation with your request. Paste it into ${chat.label}, then bring its answer back here.`;
    dom.label.textContent = reply ? 'The answer' : 'What should it do?';
    dom.text.placeholder = reply ? 'Paste here' : 'Continue from where this conversation stands';
    dom.text.value = request;
    dom.text.rows = reply ? 10 : 3;
    dom.preview.classList.toggle('hidden', reply);
    dom.preview.open = false;
    dom.previewText.textContent = '';
    dom.previewSummary.textContent = 'See exactly what is sent';
    dom.alt.classList.toggle('hidden', !viaTab);
    dom.ok.textContent = reply ? 'Add to thread' : viaTab ? 'Send' : chat.opens ? `Copy and open ${chat.label}` : 'Copy';
    dom.ok.disabled = false;
    dom.dialog.showModal();
    dom.text.focus();
  }

  async function loadPreview() {
    try {
      const { text, approxTokens, redactedCount } = await post('preview', { request: dom.text.value });
      dom.previewText.textContent = text;
      const secrets = redactedCount ? `, ${redactedCount} ${redactedCount === 1 ? 'secret' : 'secrets'} removed` : '';
      dom.previewSummary.textContent = `See exactly what is sent (about ${approxTokens.toLocaleString()} tokens${secrets})`;
      return text;
    } catch (err) {
      dom.previewText.textContent = `Could not prepare the text: ${err.message}`;
      return '';
    }
  }
  dom.preview.addEventListener('toggle', () => {
    if (dom.preview.open && !dom.previewText.textContent) loadPreview();
  });
  dom.text.addEventListener('input', () => {
    if (open && !open.reply) {
      if (open.copiedByHand) {
        open.copiedByHand = false;
        dom.ok.textContent = 'Copy';
      }
      dom.preview.open = false;
      dom.previewText.textContent = ''; // it no longer matches
    }
  });

  async function submit({ copy = false } = {}) {
    if (!open || dom.ok.disabled) return;
    const { chat, reply, missionId } = open;
    const viaTab = open.viaTab && !copy;
    const text = dom.text.value;
    if (reply && !text.trim()) {
      dom.text.focus();
      return;
    }
    dom.ok.disabled = true;
    try {
      if (reply) {
        const { turn } = await post('reply', { text });
        if (state.activeMissionId === missionId) addTurn(turn);
        dom.dialog.close();
        showToast(`Added ${chat.label}'s answer`);
        return;
      }
      if (viaTab) {
        await post('send', { request: text, viaTab: true });
        dom.dialog.close();
        onSent();
        if (state.activeMissionId === missionId) rejoinRun(missionId);
        return;
      }
      const brief = await post('preview', { request: text });
      try {
        if (!open.copiedByHand) await navigator.clipboard.writeText(brief.text);
      } catch {
        // The browser refused: put the text on screen, selected, ready to be copied by hand.
        dom.previewText.textContent = brief.text;
        dom.preview.open = true;
        getSelection().selectAllChildren(dom.previewText);
        open.copiedByHand = true;
        dom.ok.textContent = 'I copied it';
        showToast(`Copying was blocked. The text is selected below: press ${COPY_KEYS}.`, { error: true });
        return;
      }
      const { turn, url } = await post('send', { request: text });
      if (state.activeMissionId === missionId) addTurn(turn);
      dom.dialog.close();
      onSent();
      if (url) openExternalUrl(url);
      showToast(`Copied. Paste it into ${chat.label}, then bring the answer back here.`);
    } catch (err) {
      showToast(err.message, { error: true });
    } finally {
      dom.ok.disabled = false;
    }
  }

  dom.form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  dom.alt.addEventListener('click', () => submit({ copy: true }));
  dom.text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit();
  });
  for (const id of ['btn-close-sendto', 'btn-cancel-sendto']) $(id).addEventListener('click', () => dom.dialog.close());
  dom.dialog.addEventListener('close', () => {
    open = null;
  });

  return { show, renderList };
}

/** The note in the thread that work went to a web chat, with the way to bring the answer in. */
export function sentToChatHtml(turn, answered) {
  const meta = turn.metadata || {};
  const chat = WEB_CHATS.find((c) => c.id === meta.toChat);
  const label = escapeHtml(meta.toLabel || chat?.label || 'web chat');
  return `
    <div class="sent-to-head">
      <span class="handoff-route"><span class="dot ${chat?.dot || 'dot-user'}" aria-hidden="true"></span>Sent to ${label}</span>
      ${
        answered || meta.viaTab
          ? ''
          : `<span class="sent-to-actions">
              <button type="button" class="link-btn" data-send-again="${escapeHtml(meta.toChat)}">Copy again</button>
              <button type="button" class="btn-primary btn-small" data-paste-reply="${escapeHtml(meta.toChat)}">Paste its answer</button>
            </span>`
      }
    </div>
    <div class="sent-to-request">${escapeHtml(meta.request || turn.content)}</div>`;
}
