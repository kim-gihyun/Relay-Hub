// Agent connections: the first-run setup wizard and the "Connect Agents" hub.
//
// One rule drives everything here: an agent is only shown as Ready after Relay has sent it
// a real test message and received a reply. "The CLI says it is signed in" is not enough.

import { IS_MAC, isComposingKey } from './platform.js';
import { escapeHtml } from './markdown.js';

const ORDER = ['claude', 'codex', 'gemini'];

const INFO = {
  claude: {
    name: 'Claude Code',
    account: 'Claude',
    blurb: 'Sign in with your Claude account.',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyLabel: 'Anthropic API key',
  },
  codex: {
    name: 'Codex',
    account: 'ChatGPT',
    blurb: 'Sign in with your ChatGPT account.',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyLabel: 'OpenAI API key',
  },
  gemini: {
    name: 'Antigravity',
    account: 'Google',
    blurb: 'Sign in with your Google account. If the Antigravity app is signed in, Relay already is too.',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyLabel: 'Gemini API key',
  },
};

const SIGN_IN_WAIT_MS = 5 * 60 * 1000;
const POLL_MS = 1000;

let deps = null;
let status = null; // last /api/onboarding/status payload
let statusError = '';
const ui = new Map(); // agentId -> transient UI state
const waits = new Map(); // agentId -> { cancelled, resolved }

const wizard = {
  open: false,
  step: 1,
  selected: new Set(),
  runId: 0,
  running: false,
  current: null,
  mcpChoice: null, // Set of app ids the user ticked on the last step (null = not initialised)
  finishing: false,
  touched: false, // the user changed the agent choice themselves: never overwrite it
};

const $ = (id) => document.getElementById(id);
const dom = {};

function uiFor(id) {
  if (!ui.has(id)) {
    ui.set(id, {
      phase: null,
      error: null,
      note: '',
      authUrl: null,
      needsCode: false,
      codeRequired: false,
      pageOpened: false,
      keyOpen: false,
      skipped: false,
    });
  }
  return ui.get(id);
}

const agentOf = (id) => status?.agents?.find((a) => a.id === id) || null;
const isConnected = (a) => Boolean(a && (a.cliSignedIn || a.hasApiKey || a.webBridgeConnected));
const isReady = (a) => Boolean(isConnected(a) && a.verified?.ok);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function post(path, body = {}) {
  return deps.api(path, { method: 'POST', body: JSON.stringify(body) });
}

let lastFreshAt = 0;
async function refreshStatus({ fresh = false } = {}) {
  try {
    status = await deps.api(`/api/onboarding/status${fresh ? '?fresh=1' : ''}`);
    if (fresh) lastFreshAt = Date.now();
    statusError = '';
  } catch (err) {
    statusError = err.message;
    throw err;
  }
  return status;
}

/** Speak a short message to screen-reader users from inside whichever dialog is open. */
function announce(text) {
  const region = wizard.open ? dom.setupLive : dom.connectLive;
  if (!region) return;
  region.textContent = '';
  // A fresh text node after a tick is what makes assistive tech read it again.
  setTimeout(() => {
    region.textContent = text;
  }, 60);
}

function timeAgo(iso) {
  const then = Date.parse(iso || '');
  if (!Number.isFinite(then)) return '';
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

// ---------------------------------------------------------------------------
// What state is an agent in?
// ---------------------------------------------------------------------------

function describe(a) {
  const u = uiFor(a.id);
  const busy = {
    installing: 'Installing… this can take a minute',
    'signing-in': 'Waiting for you to finish signing in in your browser',
    verifying: 'Sending a test message…',
    'saving-key': 'Checking the API key…',
    'signing-out': 'Signing out…',
  }[u.phase];
  if (busy) return { key: 'busy', tone: 'busy', label: busy };

  if (isConnected(a) && a.verified?.ok) {
    return a.verified.reason === 'usage-limit'
      ? { key: 'limited', tone: 'warn', label: 'Connected — usage limit reached for now' }
      : { key: 'ready', tone: 'ok', label: 'Ready' };
  }
  if (isConnected(a) && a.verified && !a.verified.ok) {
    return { key: 'failed', tone: 'bad', label: 'Not working yet' };
  }
  if (isConnected(a)) return { key: 'unchecked', tone: 'warn', label: 'Signed in — not checked yet' };
  if (a.cliAvailable) return { key: 'signed-out', tone: 'idle', label: 'Not signed in' };
  return { key: 'missing', tone: 'idle', label: 'Not installed yet' };
}

function detailLine(a, state) {
  const parts = [];
  if (a.cliSignedIn) {
    parts.push(a.account ? `Signed in as ${a.account}` : `Signed in${a.authSource ? ` (${a.authSource})` : ''}`);
    if (a.account && a.authSource) parts.push(a.authSource);
  } else if (a.hasApiKey) {
    parts.push('Using your saved API key');
  } else if (a.webBridgeConnected) {
    parts.push('Connected through your open browser tab');
  }
  if ((state.key === 'ready' || state.key === 'limited') && a.verified?.at) {
    parts.push(`checked ${timeAgo(a.verified.at)}`);
  }
  return parts.join(' · ');
}

/** The problem to show on a card: a fresh one from this session, else the last recorded check. */
function problemFor(a, state) {
  const u = uiFor(a.id);
  if (u.error) return u.error;
  if (state.key === 'failed') {
    return {
      message: a.verified.message || `${INFO[a.id].name} did not answer the test message.`,
      hint: hintForReason(a.id, a.verified.reason),
      reason: a.verified.reason,
    };
  }
  return null;
}

function hintForReason(id, reason) {
  switch (reason) {
    case 'needs-sign-in':
      return 'Click "Sign in again" to open your browser and choose your account.';
    case 'gemini-needs-project':
      return 'Easiest fix: create a free Gemini API key and paste it below.';
    case 'no-access':
      return 'Check that this account has an active plan, or use a different account.';
    case 'model-unavailable':
      return 'Pick a different model from the model menu under the message box, then check again.';
    case 'network':
    case 'timeout':
      return 'Check your internet connection or VPN, then check again.';
    case 'not-installed':
      return 'Click "Install" and try again.';
    case 'needs-git':
      return IS_MAC
        ? 'Open Terminal, run xcode-select --install, then check again.'
        : 'Install Git for Windows from git-scm.com/downloads/win, then check again.';
    case 'unexpected-reply':
      return 'Check again. If it keeps happening, sign in again.';
    case 'simulated':
      return 'Open Settings and switch this agent\'s mode back to Auto.';
    default:
      return 'Try signing in again. If it keeps failing, use Settings → Copy Bug Report.';
  }
}

// ---------------------------------------------------------------------------
// Card rendering (shared by the wizard and the Connect hub)
// ---------------------------------------------------------------------------

function button(act, id, label, cls = 'btn-subtle', extra = '') {
  return `<button type="button" class="${cls}" data-act="${act}" data-agent="${id}" ${extra}>${escapeHtml(label)}</button>`;
}

function cardHtml(a, ctx) {
  const id = a.id;
  const info = INFO[id];
  const u = uiFor(id);
  const state = describe(a);
  const problem = problemFor(a, state);
  const queueBusy = ctx === 'wizard' && wizard.running && wizard.current !== id;
  const dis = queueBusy ? 'disabled' : '';
  const titleId = `agent-card-title-${ctx}-${id}`;
  const actions = [];
  let waiting = '';

  if (u.phase === 'signing-in') {
    const account = `<strong>${escapeHtml(info.account)}</strong>`;
    const cancelButton = button('cancel', id, ctx === 'wizard' ? 'Skip this agent' : 'Cancel');
    if (!u.pageOpened) {
      waiting = `
      <div class="agent-card-wait">
        <p>Opening the ${account} sign-in page in your browser…</p>
        <div class="agent-card-row">${cancelButton}</div>
      </div>`;
    } else {
      // Claude can finish in two ways: by itself once the account is approved, or with a code
      // the page shows. Say which one to expect, in words that are always on screen.
      const lead = u.codeRequired
        ? `Your browser should now show the ${account} sign-in page. Choose the account you want Relay to use and approve it. The page then shows a code — paste it below to finish.`
        : `Your browser should now show the ${account} sign-in page. Choose the account you want Relay to use and approve it — this screen then continues by itself.`;
      const codeLabel = u.codeRequired
        ? 'Code from the browser page'
        : 'If the browser page shows a code instead, paste it here';
      waiting = `
      <div class="agent-card-wait">
        <p>${lead}</p>
        ${
          u.needsCode
            ? `<div class="agent-card-code">
                <label for="code-${ctx}-${id}">${codeLabel}</label>
                <div class="agent-card-row">
                  <input id="code-${ctx}-${id}" class="connect-key-input" type="text" data-field="code" data-agent="${id}" placeholder="Paste the code here" autocomplete="off" spellcheck="false" />
                  ${button('submit-code', id, 'Finish sign-in', u.codeRequired ? 'btn-primary' : 'btn-subtle')}
                </div>
              </div>`
            : ''
        }
        <p class="agent-card-fine">Can’t see the page? It may have opened behind this window — switch to your browser.</p>
        <div class="agent-card-row">
          ${u.authUrl ? button('open-auth', id, 'Open the sign-in page again') : ''}
          ${cancelButton}
        </div>
      </div>`;
    }
  } else if (!u.phase) {
    const reason = problem?.reason;
    if (state.key === 'missing') {
      if (id !== 'gemini' && status?.npmAvailable === false) {
        actions.push(button('open-url', id, 'Get Node.js (needed to install)', 'btn-primary', `data-url="https://nodejs.org/en/download" ${dis}`));
      } else {
        actions.push(button('install', id, `Install ${info.name}`, 'btn-primary', dis));
      }
    } else if (state.key === 'signed-out') {
      actions.push(button('signin', id, `Sign in with ${info.account}`, 'btn-primary', dis));
    } else if (state.key === 'unchecked') {
      actions.push(button('verify', id, 'Check connection', 'btn-primary', dis));
      if (a.cliAvailable) actions.push(button('switch', id, 'Use a different account', 'btn-subtle', dis));
    } else if (state.key === 'failed') {
      if (reason === 'gemini-needs-project') {
        if (!u.keyOpen) actions.push(button('toggle-key', id, 'Use a free API key', 'btn-primary', dis));
      } else if (reason === 'needs-git') {
        // Signing in again cannot fix a missing program: offer the download instead.
        if (IS_MAC) actions.push(button('verify', id, 'Check again', 'btn-primary', dis));
        else actions.push(button('open-url', id, 'Get Git for Windows', 'btn-primary', `data-url="https://git-scm.com/downloads/win" ${dis}`));
      } else if (reason === 'network' || reason === 'timeout' || reason === 'model-unavailable') {
        actions.push(button('verify', id, 'Check again', 'btn-primary', dis));
      } else if (a.cliAvailable) {
        actions.push(button('signin', id, 'Sign in again', 'btn-primary', dis));
      }
      if (!(reason === 'network' || reason === 'timeout' || reason === 'model-unavailable')) {
        actions.push(button('verify', id, 'Check again', 'btn-subtle', dis));
      }
      if (a.cliAvailable && reason !== 'needs-git') actions.push(button('switch', id, 'Use a different account', 'btn-subtle', dis));
    } else {
      // ready / limited
      actions.push(button('verify', id, 'Check again', 'btn-subtle', dis));
      if (a.cliAvailable) actions.push(button('switch', id, 'Use a different account', 'btn-subtle', dis));
    }
    if (ctx === 'connect' && a.cliSignedIn) actions.push(button('signout', id, 'Sign out', 'btn-subtle', dis));
    if (!u.keyOpen && !(state.key === 'failed' && reason === 'gemini-needs-project')) {
      actions.push(
        button('toggle-key', id, a.hasApiKey ? 'Change API key' : 'Use an API key instead', 'link-btn agent-card-link', dis)
      );
    }
  }

  const keyRow =
    u.keyOpen && !u.phase
      ? `<div class="agent-card-key">
          <label for="key-${ctx}-${id}">${escapeHtml(info.keyLabel)}${a.hasApiKey ? ' (one is already saved — paste a new one to replace it)' : ''}</label>
          <div class="agent-card-row">
            <input id="key-${ctx}-${id}" class="connect-key-input" type="password" data-field="key" data-agent="${id}" placeholder="Paste the key here" autocomplete="off" spellcheck="false" />
            ${button('save-key', id, 'Save and check', 'btn-primary', dis)}
          </div>
          <div class="agent-card-row">
            ${button('open-url', id, id === 'gemini' ? 'Get a free key' : 'Get a key', 'btn-subtle', `data-url="${escapeHtml(info.keyUrl)}"`)}
            ${a.hasApiKey ? button('clear-key', id, 'Remove saved key', 'btn-subtle', dis) : ''}
            ${button('toggle-key', id, 'Close', 'link-btn agent-card-link')}
          </div>
          <p class="agent-card-fine">The key is stored encrypted on this computer and is only sent to ${escapeHtml(info.account)}'s own API.</p>
        </div>`
      : '';

  const problemHtml = problem
    ? `<div class="agent-card-problem" role="group" aria-label="Problem">
        <strong>${escapeHtml(problem.message || 'Something went wrong.')}</strong>
        ${problem.hint ? `<span>${escapeHtml(problem.hint)}</span>` : ''}
        ${
          problem.detail
            ? `<details><summary>Technical details</summary><pre class="mono">${escapeHtml(problem.detail)}</pre></details>`
            : ''
        }
      </div>`
    : '';

  const line = detailLine(a, state);
  return `
    <section class="connect-card agent-card tone-${state.tone}${ctx === 'wizard' && wizard.current === id ? ' is-current' : ''}" data-agent-card="${id}" aria-labelledby="${titleId}">
      <div class="connect-card-head">
        <div class="agent-status-left">
          <span class="dot dot-${id}" aria-hidden="true"></span>
          <h3 id="${titleId}" class="agent-card-title">${escapeHtml(info.name)}</h3>
        </div>
        <span class="agent-card-badge tone-${state.tone}">${state.tone === 'busy' ? '<span class="agent-card-spinner" aria-hidden="true"></span>' : ''}${escapeHtml(state.label)}</span>
      </div>
      ${line ? `<p class="agent-card-line">${escapeHtml(line)}</p>` : ''}
      ${u.note && !problem ? `<p class="agent-card-note">${escapeHtml(u.note)}</p>` : ''}
      ${u.skipped && !isConnected(a) && !u.phase ? '<p class="agent-card-note">Skipped for now — you can connect it here whenever you like.</p>' : ''}
      ${problemHtml}
      ${waiting}
      ${actions.length ? `<div class="agent-card-row agent-card-actions">${actions.join('')}</div>` : ''}
      ${keyRow}
    </section>`;
}

/** Replace a container's HTML without losing what the user is typing or where the focus is. */
function paint(container, html) {
  if (!container || container.__lastHtml === html) return;
  const active = document.activeElement;
  const hadFocus = active && container.contains(active);
  const focusKey = hadFocus
    ? active.dataset.field
      ? `[data-field="${active.dataset.field}"][data-agent="${active.dataset.agent}"]`
      : active.dataset.act
        ? `[data-act="${active.dataset.act}"][data-agent="${active.dataset.agent}"]`
        : active.name === 'setup-agent' || active.name === 'setup-mcp'
          ? `input[name="${active.name}"][value="${active.value}"]`
          : null
    : null;
  const selection =
    hadFocus && active.dataset.field && typeof active.selectionStart === 'number'
      ? [active.selectionStart, active.selectionEnd]
      : null;
  const typed = new Map();
  container.querySelectorAll('input[data-field]').forEach((input) => {
    if (input.value) typed.set(`${input.dataset.field}:${input.dataset.agent}`, input.value);
  });

  container.innerHTML = html;
  container.__lastHtml = html;

  container.querySelectorAll('input[data-field]').forEach((input) => {
    const value = typed.get(`${input.dataset.field}:${input.dataset.agent}`);
    if (value) input.value = value;
  });
  if (hadFocus) {
    const next =
      (focusKey && container.querySelector(focusKey)) ||
      container.querySelector('.agent-card.is-current button:not([disabled])') ||
      container.querySelector('button:not([disabled]), input:not([disabled])');
    if (next) {
      next.focus({ preventScroll: true });
      if (selection && typeof next.setSelectionRange === 'function') {
        try {
          next.setSelectionRange(selection[0], selection[1]);
        } catch {
          // not a text field any more
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Actions on one agent
// ---------------------------------------------------------------------------

function render() {
  if (wizard.open) renderWizard();
  if (dom.connectDialog?.open) renderConnect();
}

function fail(id, message, hint = '', extra = {}) {
  uiFor(id).error = { message, hint, ...extra };
}

async function doInstall(id) {
  const u = uiFor(id);
  u.phase = 'installing';
  u.error = null;
  render();
  announce(`Installing ${INFO[id].name}. This can take a minute.`);
  try {
    await post('/api/onboarding/install-cli', { agentId: id });
    await refreshStatus({ fresh: true }).catch(() => {});
    if (!agentOf(id)?.cliAvailable) {
      fail(id, `${INFO[id].name} was installed, but Relay cannot find it yet.`, 'Close and reopen Relay Hub, then run the check again.');
      return false;
    }
    return true;
  } catch (err) {
    fail(id, `${INFO[id].name} could not be installed.`, err.message);
    return false;
  } finally {
    u.phase = null;
    render();
    deps.onAgentsChanged?.();
  }
}

/** Resolves 'signed-in' | 'cancelled' | 'not-completed' | 'code-rejected' | 'timeout'. */
async function waitForSignIn(id, token) {
  const started = Date.now();
  let signedInSince = 0;
  // "Signed in" only means something new if the agent was signed out before: an expired or old
  // account also counts as signed in until the new sign-in is finished.
  let sawSignedOut = !agentOf(id)?.cliSignedIn;
  while (Date.now() - started < SIGN_IN_WAIT_MS) {
    await Promise.race([sleep(POLL_MS), token.woken]);
    if (token.cancelled) return 'cancelled';
    if (token.resolved) return token.resolved;
    if (token.submitting) continue; // a pasted code is being checked: its answer decides
    try {
      await refreshStatus();
    } catch {
      continue; // Relay is restarting or briefly busy
    }
    if (token.cancelled) return 'cancelled';
    if (token.resolved) return token.resolved;
    if (token.submitting) continue;
    const a = agentOf(id);
    if (!a) continue;
    if (a.cliSignedIn) {
      if (!a.signInActive) return a.signInFailed ? 'not-completed' : 'signed-in';
      if (!sawSignedOut) continue;
      signedInSince = signedInSince || Date.now();
      if (Date.now() - signedInSince > 6000) return 'signed-in';
      continue;
    }
    sawSignedOut = true;
    signedInSince = 0;
    if (!a.signInActive) {
      // The sign-in helper has exited: ask once more without the cache before giving up.
      await refreshStatus({ fresh: true }).catch(() => {});
      if (token.cancelled) return 'cancelled';
      if (token.resolved) return token.resolved;
      return agentOf(id)?.cliSignedIn ? 'signed-in' : 'not-completed';
    }
  }
  return 'timeout';
}

/** One sign-in attempt. `wake` ends the current pause, so a click is answered at once. */
function newWaitToken() {
  const token = { cancelled: false, resolved: null, submitting: false };
  token.woken = new Promise((resolve) => {
    token.wake = resolve;
  });
  return token;
}

async function doSignIn(id, { switchAccount = false } = {}) {
  const u = uiFor(id);
  u.phase = 'signing-in';
  u.error = null;
  u.note = '';
  u.skipped = false;
  u.authUrl = null;
  u.needsCode = false;
  u.codeRequired = false;
  u.pageOpened = false;
  render();
  let outcome = 'error';
  const token = newWaitToken();
  waits.set(id, token);
  try {
    const launch = post('/api/onboarding/login-cli', { agentId: id, switchAccount });
    launch.catch(() => {}); // after a cancel nobody is waiting for it any more
    const res = await Promise.race([launch, token.woken.then(() => ({ cancelled: true }))]);
    if (res.cancelled || token.cancelled) {
      outcome = 'cancelled';
    } else if (res.alreadySignedIn) {
      outcome = 'signed-in';
    } else {
      u.authUrl = res.authUrl || null;
      u.needsCode = Boolean(res.needsCodeOption);
      u.codeRequired = Boolean(res.codeRequired);
      u.pageOpened = true;
      render();
      announce(
        u.codeRequired
          ? `Your browser is opening the ${INFO[id].account} sign-in page. Choose your account there, then paste the code it shows into Relay.`
          : `Your browser is opening the ${INFO[id].account} sign-in page. Choose your account there; Relay then continues by itself.`
      );
      outcome = await waitForSignIn(id, token);
    }
  } catch (err) {
    if (token.cancelled) outcome = 'cancelled';
    else fail(id, `The ${INFO[id].account} sign-in could not be started.`, err.message);
  } finally {
    if (waits.get(id) === token) waits.delete(id);
  }
  u.phase = null;
  u.authUrl = null;
  u.needsCode = false;
  u.codeRequired = false;
  u.pageOpened = false;
  if (outcome === 'code-rejected') {
    fail(
      id,
      'That code was not accepted.',
      'It may be incomplete, expired or from an earlier attempt. Click "Sign in" to try again — the new page gives a new code.'
    );
  } else if (outcome === 'timeout') {
    fail(id, 'The sign-in was not finished in time.', 'Click "Sign in" to try again.');
    post('/api/onboarding/cancel-login', { agentId: id }).catch(() => {});
  } else if (outcome === 'not-completed') {
    fail(id, 'The sign-in was not completed.', 'Click "Sign in" to try again, and choose an account in the browser page that opens.');
  } else if (outcome === 'cancelled') {
    u.skipped = true;
  }
  // The server asked this CLI the moment its sign-in finished, so its answer is up to date.
  if (outcome !== 'signed-in') render();
  await refreshStatus({ fresh: outcome !== 'signed-in' }).catch(() => {});
  render();
  deps.onAgentsChanged?.();
  if (outcome === 'signed-in') announce(`Signed in to ${INFO[id].name}.`);
  return outcome;
}

async function doVerify(id) {
  const u = uiFor(id);
  u.phase = 'verifying';
  u.error = null;
  u.note = '';
  render();
  announce(`Sending a test message to ${INFO[id].name}.`);
  let ok = false;
  try {
    const res = await post('/api/onboarding/verify', { agentId: id });
    ok = Boolean(res.ok);
    if (!ok) {
      fail(id, res.message || `${INFO[id].name} did not answer.`, res.hint || hintForReason(id, res.reason), {
        detail: res.detail || '',
        reason: res.reason || 'error',
      });
    } else if (res.modelChanged) {
      u.note = res.message;
    } else if (res.limited) {
      u.note = res.message;
    }
    // The one failure with a known cure: open the API key field straight away.
    if (!ok && res.reason === 'gemini-needs-project') u.keyOpen = true;
    announce(ok ? `${INFO[id].name} is ready.` : `${INFO[id].name}: ${res.message || 'the check failed'}`);
  } catch (err) {
    fail(id, 'The connection check could not run.', err.message);
  }
  u.phase = null;
  await refreshStatus().catch(() => {});
  render();
  deps.onAgentsChanged?.();
  return ok;
}

async function doSaveKey(id, key) {
  const u = uiFor(id);
  if (!key) {
    fail(id, 'Paste the API key first.');
    render();
    return false;
  }
  u.phase = 'saving-key';
  u.error = null;
  render();
  try {
    await deps.api('/api/config', { method: 'PUT', body: JSON.stringify({ agents: { [id]: { apiKey: key } } }) });
    const test = await post('/api/onboarding/test-agent', { agentId: id });
    if (!test.ok) {
      // A rejected key must not stay saved: it would be used (and fail) on the next chat.
      await deps
        .api('/api/config', { method: 'PUT', body: JSON.stringify({ agents: { [id]: { clearApiKey: true } } }) })
        .catch(() => {});
      u.phase = null;
      fail(id, 'That API key was not accepted.', test.message || 'Check that you copied the whole key.');
      await refreshStatus().catch(() => {});
      render();
      return false;
    }
  } catch (err) {
    u.phase = null;
    fail(id, 'The API key could not be saved.', err.message);
    render();
    return false;
  }
  u.phase = null;
  u.keyOpen = false;
  container_clearField(id, 'key');
  await refreshStatus({ fresh: true }).catch(() => {});
  return doVerify(id);
}

function container_clearField(id, field) {
  document
    .querySelectorAll(`input[data-field="${field}"][data-agent="${id}"]`)
    .forEach((input) => {
      input.value = '';
    });
}

async function doSubmitCode(id, code) {
  if (!code) {
    deps.showToast('Paste the code from the browser page first');
    return;
  }
  // While the code is being checked, the regular poll must not conclude anything by itself.
  const token = waits.get(id);
  if (token?.submitting) return; // pressed twice: the first one is still being checked
  if (token) token.submitting = true;
  deps.showToast('Checking the code…');
  try {
    const res = await post('/api/onboarding/submit-code', { agentId: id, code });
    container_clearField(id, 'code');
    if (res.signedIn) {
      if (token) token.resolved = 'signed-in';
      token?.wake();
    } else if (res.rejected) {
      if (token) token.resolved = 'code-rejected';
      token?.wake();
      if (!token) deps.showToast('That code was not accepted — click "Sign in" to try again', { error: true });
    } else {
      deps.showToast('Code sent — waiting for the sign-in to finish');
    }
  } catch (err) {
    deps.showToast(`Sign-in failed: ${err.message}`, { error: true });
  } finally {
    if (token) token.submitting = false;
  }
}

async function doCancel(id) {
  const token = waits.get(id);
  if (token) token.cancelled = true;
  token?.wake();
  await post('/api/onboarding/cancel-login', { agentId: id }).catch(() => {});
}

async function doSignOut(id) {
  const ok = await deps.confirmAction({
    title: `Sign out of ${INFO[id].name}?`,
    message: `Relay will stop being able to use ${INFO[id].name} until you sign in again. This also signs the ${INFO[id].name} command-line tool out on this computer.`,
    confirmLabel: 'Sign out',
  });
  if (!ok) return;
  const u = uiFor(id);
  u.phase = 'signing-out';
  u.error = null;
  render();
  try {
    await post('/api/onboarding/logout-cli', { agentId: id });
  } catch (err) {
    fail(id, 'Sign-out did not finish.', err.message);
  }
  u.phase = null;
  await refreshStatus({ fresh: true }).catch(() => {});
  render();
  deps.onAgentsChanged?.();
}

function openExternal(url) {
  let parsed = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== 'https:') return;
  post('/api/open-url', { url: parsed.href }).catch(() => window.open(parsed.href, '_blank', 'noopener,noreferrer'));
}

/** Sign in (if needed) and then prove the connection - used for one card's button. */
async function connectOne(id, { switchAccount = false } = {}) {
  if (switchAccount) {
    const a = agentOf(id);
    const who = a?.account ? ` (${a.account})` : '';
    const ok = await deps.confirmAction({
      title: `Use a different ${INFO[id].account} account?`,
      message:
        !a?.usesAntigravityCli
          ? `Relay will open the ${INFO[id].account} sign-in page so you can pick another account. Your current sign-in${who} stays until the new one is finished.`
          : `This signs ${INFO[id].name} out of the current account${who} on this computer, then opens the ${INFO[id].account} sign-in page so you can pick another one.`,
      confirmLabel: 'Continue',
      danger: false,
    });
    if (!ok) return;
  }
  const outcome = await doSignIn(id, { switchAccount });
  if (outcome === 'signed-in') await doVerify(id);
}

async function handleAction(event) {
  const target = event.target.closest('[data-act]');
  if (!target || target.disabled) return;
  const host = event.currentTarget || document;
  const id = target.dataset.agent;
  const act = target.dataset.act;
  if (!INFO[id]) return;
  const u = uiFor(id);
  const scope = target.closest('[data-agent-card]') || document;
  const fieldValue = (field) => scope.querySelector(`input[data-field="${field}"]`)?.value.trim() || '';

  switch (act) {
    case 'install':
      if (await doInstall(id)) {
        const a = agentOf(id);
        if (a && !isConnected(a)) await connectOne(id);
        else if (a) await doVerify(id);
      }
      break;
    case 'signin':
      await connectOne(id);
      break;
    case 'switch':
      await connectOne(id, { switchAccount: true });
      break;
    case 'verify':
      await doVerify(id);
      break;
    case 'cancel':
      await doCancel(id);
      break;
    case 'submit-code':
      await doSubmitCode(id, fieldValue('code'));
      break;
    case 'open-auth':
      if (u.authUrl) openExternal(u.authUrl);
      break;
    case 'open-url':
      openExternal(target.dataset.url);
      break;
    case 'toggle-key':
      u.keyOpen = !u.keyOpen;
      if (u.keyOpen) u.error = u.error?.reason ? u.error : null;
      render();
      if (u.keyOpen) host.querySelector(`[data-agent-card="${id}"] input[data-field="key"]`)?.focus();
      break;
    case 'save-key':
      await doSaveKey(id, fieldValue('key'));
      break;
    case 'clear-key': {
      const ok = await deps.confirmAction({
        title: 'Remove the saved API key?',
        message: `Relay will forget the ${INFO[id].keyLabel} stored on this computer.`,
        confirmLabel: 'Remove key',
      });
      if (!ok) break;
      await deps
        .api('/api/config', { method: 'PUT', body: JSON.stringify({ agents: { [id]: { clearApiKey: true } } }) })
        .catch((err) => deps.showToast(`Could not remove the key: ${err.message}`, { error: true }));
      await refreshStatus({ fresh: true }).catch(() => {});
      render();
      deps.onAgentsChanged?.();
      break;
    }
    case 'signout':
      await doSignOut(id);
      break;
    default:
      break;
  }
}

function handleFieldEnter(event) {
  if (event.key !== 'Enter' || isComposingKey(event)) return;
  const input = event.target.closest('input[data-field]');
  if (!input) return;
  event.preventDefault();
  const act = input.dataset.field === 'code' ? 'submit-code' : 'save-key';
  input.closest('[data-agent-card]')?.querySelector(`[data-act="${act}"]`)?.click();
}

// ---------------------------------------------------------------------------
// First-run wizard
// ---------------------------------------------------------------------------

const selectedIds = () => ORDER.filter((id) => wizard.selected.has(id));
const readyCount = () => selectedIds().filter((id) => isReady(agentOf(id))).length;

function setStep(step) {
  wizard.step = step;
  renderWizard();
  // Move focus to the heading so keyboard and screen-reader users land at the top of the step.
  dom.setupTitle?.focus({ preventScroll: true });
}

function renderWizardStep1() {
  if (!status) {
    return `<p class="empty-note">${statusError ? `Could not check your agents: ${escapeHtml(statusError)}` : 'Checking what is already installed…'}</p>`;
  }
  const rows = ORDER.map((id) => {
    const a = agentOf(id);
    const info = INFO[id];
    const found = isReady(a)
      ? `Ready${a.account ? ` · ${a.account}` : ''}`
      : a?.cliSignedIn
        ? `Already signed in${a.account ? ` as ${a.account}` : ''}`
        : a?.hasApiKey
          ? 'API key saved'
          : a?.cliAvailable
            ? 'Installed — needs sign-in'
            : 'Relay will install it';
    return `
      <label class="setup-choice">
        <input type="checkbox" name="setup-agent" value="${id}" ${wizard.selected.has(id) ? 'checked' : ''} />
        <span class="dot dot-${id}" aria-hidden="true"></span>
        <span class="setup-choice-text">
          <strong>${escapeHtml(info.name)}</strong>
          <span>${escapeHtml(info.blurb)}</span>
        </span>
        <span class="setup-choice-state">${escapeHtml(found)}</span>
      </label>`;
  }).join('');
  return `
    <fieldset class="setup-choices">
      <legend>Which agents do you want to use in Relay?</legend>
      ${rows}
    </fieldset>
    <p class="setup-fine">Sign-in happens on each provider's own website, in your browser. Relay never sees your password. You only need one agent to start; you can add the others later from <strong>Connect</strong>.</p>`;
}

function renderWizardStep2() {
  const ids = selectedIds();
  const cards = ids.map((id) => (agentOf(id) ? cardHtml(agentOf(id), 'wizard') : '')).join('');
  const done = readyCount();
  const summary = wizard.running
    ? `Connecting ${ids.length === 1 ? 'your agent' : `agent ${Math.max(1, ids.indexOf(wizard.current) + 1)} of ${ids.length}`}…`
    : `${done} of ${ids.length} connected and checked.`;
  return `
    <p class="setup-progress">${escapeHtml(summary)}</p>
    <div class="connect-agents-list">${cards}</div>`;
}

function renderWizardStep3() {
  const ids = selectedIds();
  const rows = ids
    .map((id) => {
      const a = agentOf(id);
      const state = a ? describe(a) : { tone: 'idle', label: 'Unknown' };
      return `<li class="setup-summary-row"><span class="dot dot-${id}" aria-hidden="true"></span><strong>${escapeHtml(INFO[id].name)}</strong><span class="agent-card-badge tone-${state.tone}">${escapeHtml(state.label)}</span></li>`;
    })
    .join('');

  const apps = status?.mcpApps || [];
  const addable = apps.filter((m) => m.detected && !m.registered);
  const already = apps.filter((m) => m.registered);
  // Opt-in: this edits other apps' settings files, so nothing is ticked until the user ticks it.
  if (wizard.mcpChoice === null) wizard.mcpChoice = new Set();
  const mcpHtml =
    addable.length || already.length
      ? `<fieldset class="setup-choices setup-mcp">
          <legend>Share Relay's memory with your other AI apps (optional)</legend>
          <p class="setup-fine">Tick an app to add one <span class="mono">relay-hub</span> tool entry to its settings file, so it can read and save the same shared memory when you use it outside Relay. Nothing is added unless you tick it, and handoffs inside Relay work either way. A backup of each file is kept. You can add or remove it any time in <strong>Connect</strong>, and uninstalling Relay removes it.</p>
          ${addable
            .map(
              (m) => `
            <label class="setup-choice compact">
              <input type="checkbox" name="setup-mcp" value="${escapeHtml(m.id)}" ${wizard.mcpChoice.has(m.id) ? 'checked' : ''} />
              <span class="setup-choice-text"><strong>${escapeHtml(m.label)}</strong><span class="mono">${escapeHtml(m.path)}</span></span>
            </label>`
            )
            .join('')}
          ${already.length ? `<p class="setup-fine">Already added: ${escapeHtml(already.map((m) => m.label).join(', '))}.</p>` : ''}
        </fieldset>`
      : '';

  return `
    <ul class="setup-summary">${rows}</ul>
    ${mcpHtml}
    <div class="setup-tips">
      <strong>How a handoff works</strong>
      <ol>
        <li>Type your request and choose an agent under the message box.</li>
        <li>When it answers, use the <span class="mono">→ Codex</span> / <span class="mono">→ Claude Code</span> buttons under the reply to hand the same conversation to another agent.</li>
        <li>If an agent ever stops working, open <strong>Connect</strong> — it shows what is wrong and how to fix it.</li>
      </ol>
    </div>`;
}

function renderWizard() {
  if (!wizard.open) return;
  const ids = selectedIds();
  const done = readyCount();
  const ledes = {
    1: 'Pick the agents you use. Relay opens each one\'s sign-in page in your browser, then sends a test message to make sure it really works.',
    2: 'Relay connects each agent in turn. If a sign-in page opens in your browser, finish it there. Each card below shows what it still needs.',
    3: done === ids.length ? 'Everything you picked is connected and has answered a test message.' : `${done} of ${ids.length} agents are ready. You can finish the others later from Connect.`,
  };
  const titles = { 1: 'Set up Relay', 2: 'Sign in to your agents', 3: done ? 'You are ready to go' : 'Setup is not finished' };
  dom.setupTitle.textContent = titles[wizard.step];
  dom.setupLede.textContent = ledes[wizard.step];
  dom.setupSteps.forEach((li) => {
    const n = Number(li.dataset.setupStep);
    li.classList.toggle('active', n === wizard.step);
    li.classList.toggle('done', n < wizard.step);
    if (n === wizard.step) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  });

  const html = wizard.step === 1 ? renderWizardStep1() : wizard.step === 2 ? renderWizardStep2() : renderWizardStep3();
  paint(dom.setupBody, html);

  dom.btnSetupBack.classList.toggle('hidden', wizard.step === 1);
  dom.btnSetupBack.disabled = wizard.finishing;
  dom.btnSetupSkip.textContent = wizard.step === 3 ? 'Close' : 'Skip for now';
  dom.btnSetupSkip.classList.toggle('hidden', wizard.step === 3 && done > 0);
  if (wizard.step === 1) {
    dom.btnSetupNext.textContent = 'Continue';
    dom.btnSetupNext.disabled = !status || wizard.selected.size === 0;
  } else if (wizard.step === 2) {
    dom.btnSetupNext.textContent = wizard.running ? 'Connecting…' : done === ids.length ? 'Continue' : `Continue with ${done} of ${ids.length}`;
    dom.btnSetupNext.disabled = wizard.running || done === 0;
  } else {
    dom.btnSetupNext.textContent = wizard.finishing ? 'Finishing…' : 'Start using Relay';
    dom.btnSetupNext.disabled = wizard.finishing || done === 0;
  }
}

/** Connect one agent end to end: install if missing, sign in if needed, then prove it answers. */
async function connectInQueue(id, runId) {
  const stillMine = () => runId === wizard.runId && wizard.open;
  const u = uiFor(id);
  u.error = null;
  u.skipped = false;
  let a = agentOf(id);
  if (!a) return;
  if (!a.cliAvailable && !isConnected(a)) {
    if (id !== 'gemini' && status?.npmAvailable === false) {
      fail(id, `Relay needs Node.js to install ${INFO[id].name}.`, 'Install Node.js from nodejs.org, reopen Relay Hub and run setup again — or paste an API key instead.');
      render();
      return;
    }
    if (!(await doInstall(id)) || !stillMine()) return;
    a = agentOf(id);
  }
  if (a && !isConnected(a)) {
    const outcome = await doSignIn(id);
    if (outcome !== 'signed-in' || !stillMine()) return;
  }
  await doVerify(id);
}

async function runQueue() {
  const runId = ++wizard.runId;
  wizard.running = true;
  renderWizard();
  try {
    // The wizard's first page has usually just asked every CLI.
    await refreshStatus({ fresh: Date.now() - lastFreshAt > 10000 }).catch(() => {});
    for (const id of selectedIds()) {
      if (runId !== wizard.runId || !wizard.open) return;
      wizard.current = id;
      renderWizard();
      await connectInQueue(id, runId);
    }
  } finally {
    if (runId === wizard.runId) {
      wizard.running = false;
      wizard.current = null;
      renderWizard();
      const ids = selectedIds();
      if (wizard.open && wizard.step === 2 && ids.length && readyCount() === ids.length) {
        announce('All agents are connected.');
        setStep(3);
      }
    }
  }
}

function stopQueue() {
  wizard.runId += 1;
  wizard.running = false;
  wizard.current = null;
  for (const id of ORDER) {
    if (uiFor(id).phase === 'signing-in') doCancel(id);
  }
}

async function saveSetup(patch) {
  try {
    const res = await deps.api('/api/onboarding/setup', { method: 'PUT', body: JSON.stringify(patch) });
    if (status) status.setup = res.setup;
    return true;
  } catch (err) {
    deps.showToast(`Could not save setup: ${err.message}`, { error: true });
    return false;
  }
}

async function wizardNext() {
  if (wizard.step === 1) {
    wizard.selected = new Set(
      [...dom.setupBody.querySelectorAll('input[name="setup-agent"]:checked')].map((input) => input.value)
    );
    if (!wizard.selected.size) return;
    await saveSetup({ selectedAgents: selectedIds() });
    for (const id of ORDER) {
      const u = uiFor(id);
      u.error = null;
      u.skipped = false;
    }
    setStep(2);
    runQueue();
    return;
  }
  if (wizard.step === 2) {
    wizard.mcpChoice = null;
    await refreshStatus().catch(() => {});
    setStep(3);
    return;
  }
  // Step 3: finish
  wizard.finishing = true;
  renderWizard();
  const apps = [...(wizard.mcpChoice || [])];
  if (apps.length) {
    try {
      await post('/api/onboarding/sync-mcp', { apps });
    } catch (err) {
      deps.showToast(`Could not add Relay to your other apps: ${err.message}`, { error: true });
    }
  }
  const saved = await saveSetup({ completed: true, selectedAgents: selectedIds() });
  wizard.finishing = false;
  if (!saved) {
    renderWizard();
    return;
  }
  closeWizard();
  deps.onAgentsChanged?.();
  deps.onSetupDone?.();
  deps.showToast('Relay is ready — your agents are connected');
}

function wizardBack() {
  if (wizard.step === 2) {
    stopQueue();
    setStep(1);
  } else if (wizard.step === 3) {
    setStep(2);
  }
}

async function wizardSkip() {
  stopQueue();
  // "Skip" is an explicit choice, so the wizard does not come back on the next launch.
  await saveSetup({ skipped: true, selectedAgents: selectedIds() });
  closeWizard();
  deps.onSetupDone?.();
  if (!readyCount()) deps.showToast('Setup skipped — open Connect when you want to sign in');
}

function closeWizard() {
  wizard.open = false;
  if (dom.setupDialog.open) dom.setupDialog.close();
}

/** Tick the agents chosen last time, or (first run) the ones already present on this computer. */
function preselectAgents() {
  const saved = status?.setup?.selectedAgents || [];
  const detected = ORDER.filter((id) => {
    const a = agentOf(id);
    return a && (a.cliAvailable || isConnected(a));
  });
  wizard.selected = new Set(saved.length ? saved : detected);
}

export async function openWizard() {
  if (wizard.open) return;
  wizard.open = true;
  wizard.step = 1;
  wizard.mcpChoice = null;
  wizard.finishing = false;
  wizard.touched = false;
  wizard.selected = new Set();
  if (status) preselectAgents();
  for (const id of ORDER) {
    const u = uiFor(id);
    u.error = null;
    u.note = '';
    u.skipped = false;
    u.keyOpen = false;
  }
  if (dom.connectDialog.open) dom.connectDialog.close();
  dom.setupBody.__lastHtml = null;
  dom.setupDialog.showModal();
  renderWizard();
  dom.setupTitle.focus({ preventScroll: true });
  try {
    await refreshStatus({ fresh: true });
  } catch {
    // renderWizardStep1 shows the error
  }
  // The fresh check can take a few seconds: keep whatever the user ticked in the meantime.
  if (wizard.open && wizard.step === 1 && !wizard.touched) preselectAgents();
  renderWizard();
}

/** Called once at startup: shows the wizard until setup was finished or explicitly skipped. */
export async function maybeStartFirstRun() {
  try {
    await refreshStatus();
  } catch {
    return false;
  }
  if (!status?.setup?.needsSetup) return false;
  await openWizard();
  return true;
}

// ---------------------------------------------------------------------------
// Connect hub
// ---------------------------------------------------------------------------

function renderConnect() {
  if (!status) {
    paint(
      dom.connectList,
      `<div class="empty-note">${statusError ? `Could not check your agents: ${escapeHtml(statusError)}` : 'Checking agents…'}</div>`
    );
    return;
  }
  paint(dom.connectList, ORDER.map((id) => (agentOf(id) ? cardHtml(agentOf(id), 'connect') : '')).join(''));

  const apps = status.mcpApps || [];
  paint(
    dom.connectMcpGrid,
    apps
      .map((m) => {
        const text = m.registered ? 'Added' : m.detected ? 'Not added' : 'Not installed';
        return `
        <div class="mcp-app-pill ${m.registered ? 'linked' : ''}" title="${escapeHtml(m.path)}">
          <span>${escapeHtml(m.label)}</span>
          <span class="mcp-app-state">${text}</span>
          <span class="mcp-dot" aria-hidden="true"></span>
        </div>`;
      })
      .join('')
  );
  dom.btnUnsyncMcp.disabled = !apps.some((m) => m.registered);
  dom.btnSyncMcp.disabled = !apps.some((m) => m.detected);
}

export async function openConnect() {
  if (!dom.connectDialog.open) dom.connectDialog.showModal();
  dom.connectList.__lastHtml = null;
  renderConnect();
  // What Relay last knew comes at once; asking every CLI again takes a few seconds.
  for (const fresh of [false, true]) {
    await refreshStatus({ fresh }).catch(() => {}); // renderConnect shows the error
    renderConnect();
  }
}

async function syncMcp({ unregister = false } = {}) {
  if (unregister) {
    const ok = await deps.confirmAction({
      title: 'Remove Relay from your other apps?',
      message: 'The relay-hub tool entry is removed from Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI and Cursor. Nothing else in their settings is changed, and your Relay chats stay here.',
      confirmLabel: 'Remove',
    });
    if (!ok) return;
  }
  const btn = unregister ? dom.btnUnsyncMcp : dom.btnSyncMcp;
  btn.disabled = true;
  try {
    const res = await post('/api/onboarding/sync-mcp', unregister ? { unregister: true } : {});
    if (status && res.mcpApps) status.mcpApps = res.mcpApps;
    const count = (res.mcpApps || []).filter((m) => m.registered).length;
    deps.showToast(unregister ? 'Removed Relay from your other apps' : `Relay is now available in ${count} app${count === 1 ? '' : 's'}`);
  } catch (err) {
    deps.showToast(`${unregister ? 'Removing' : 'Adding'} failed: ${err.message}`, { error: true });
  } finally {
    btn.disabled = false;
    render();
  }
}

export function runSyncMcp() {
  return syncMcp();
}

async function togglePairing() {
  const showing = !dom.pairingRow.classList.contains('hidden');
  if (showing) {
    dom.pairingRow.classList.add('hidden');
    dom.pairingCode.textContent = '';
    dom.btnShowPairing.textContent = 'Show pairing code';
    dom.btnShowPairing.setAttribute('aria-expanded', 'false');
    return;
  }
  try {
    const res = await deps.api('/api/bridge-pairing');
    dom.pairingCode.textContent = res.pairingCode || '';
    dom.pairingRow.classList.remove('hidden');
    dom.btnShowPairing.textContent = 'Hide pairing code';
    dom.btnShowPairing.setAttribute('aria-expanded', 'true');
  } catch (err) {
    deps.showToast(`Could not load the pairing code: ${err.message}`, { error: true });
  }
}

const UPDATE_WORDS = {
  updated: (r) => (r.from && r.to ? `updated ${r.from} → ${r.to}` : 'updated'),
  repaired: (r) => `repaired${r.to ? ` (${r.to})` : ''}`,
  current: (r) => `already the latest${r.to ? ` (${r.to})` : ''}`,
  'not-installed': () => 'not installed',
  'self-updating': (r) => r.message,
  busy: (r) => r.message,
  failed: (r) => `not updated. ${r.message}`,
};

async function updateClis() {
  const btn = dom.btnUpdateClis;
  btn.disabled = true;
  btn.textContent = 'Updating…';
  dom.updateResults.classList.remove('hidden');
  dom.updateResults.textContent = 'Checking each agent for a newer version. A download can take a minute. You can keep using Relay.';
  announce(dom.updateResults.textContent);
  try {
    const { results = [] } = await post('/api/onboarding/update-clis');
    dom.updateResults.innerHTML = `<ul>${results
      .map((r) => `<li data-status="${escapeHtml(r.status)}"><strong>${escapeHtml(r.label)}</strong> ${escapeHtml((UPDATE_WORDS[r.status] || (() => r.status))(r))}</li>`)
      .join('')}</ul>`;
    announce(dom.updateResults.textContent);
    await refreshStatus({ fresh: true }).catch(() => {});
    render();
    deps.onAgentsChanged?.();
  } catch (err) {
    dom.updateResults.textContent = `The update could not run: ${err.message}`;
    announce(dom.updateResults.textContent);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Update CLIs';
  }
}

function makeLiveRegion(dialog) {
  const region = document.createElement('div');
  region.className = 'sr-only';
  region.setAttribute('role', 'status');
  region.setAttribute('aria-live', 'polite');
  dialog.appendChild(region);
  return region;
}

export function initSetup(dependencies) {
  deps = dependencies;
  Object.assign(dom, {
    setupDialog: $('setup-dialog'),
    setupTitle: $('setup-title'),
    setupLede: $('setup-lede'),
    setupBody: $('setup-body'),
    setupSteps: [...document.querySelectorAll('[data-setup-step]')],
    btnSetupSkip: $('btn-setup-skip'),
    btnSetupBack: $('btn-setup-back'),
    btnSetupNext: $('btn-setup-next'),
    connectDialog: $('connect-dialog'),
    connectList: $('connect-agents-list'),
    connectMcpGrid: $('connect-mcp-grid'),
    btnSyncMcp: $('btn-connect-sync-mcp'),
    btnUnsyncMcp: $('btn-connect-unsync-mcp'),
    btnShowPairing: $('btn-show-pairing'),
    pairingRow: $('pairing-code-row'),
    pairingCode: $('pairing-code'),
    btnRunSetup: $('btn-connect-run-setup'),
    btnUpdateClis: $('btn-connect-update-clis'),
    updateResults: $('cli-update-results'),
    btnRefresh: $('btn-connect-refresh'),
    btnCloseConnect: $('btn-close-connect'),
    btnDoneConnect: $('btn-done-connect'),
  });
  dom.setupLive = makeLiveRegion(dom.setupDialog);
  dom.connectLive = makeLiveRegion(dom.connectDialog);

  for (const container of [dom.setupBody, dom.connectList]) {
    container.addEventListener('click', handleAction);
    container.addEventListener('keydown', handleFieldEnter);
  }
  dom.setupBody.addEventListener('change', (event) => {
    const input = event.target;
    if (input.name === 'setup-agent') {
      wizard.touched = true;
      if (input.checked) wizard.selected.add(input.value);
      else wizard.selected.delete(input.value);
      dom.setupBody.__lastHtml = null;
      dom.btnSetupNext.disabled = wizard.selected.size === 0;
    } else if (input.name === 'setup-mcp' && wizard.mcpChoice) {
      if (input.checked) wizard.mcpChoice.add(input.value);
      else wizard.mcpChoice.delete(input.value);
      dom.setupBody.__lastHtml = null;
    }
  });

  dom.btnSetupNext.addEventListener('click', wizardNext);
  dom.btnSetupBack.addEventListener('click', wizardBack);
  dom.btnSetupSkip.addEventListener('click', wizardSkip);
  // Escape (or any other close) must stop background sign-in polling too.
  dom.setupDialog.addEventListener('close', () => {
    if (!wizard.open) return;
    wizard.open = false;
    stopQueue();
    deps.onSetupDone?.();
    if (status?.setup?.needsSetup) deps.showToast('Setup is not finished — open Connect to continue');
  });

  dom.btnCloseConnect.addEventListener('click', () => dom.connectDialog.close());
  dom.btnDoneConnect.addEventListener('click', () => dom.connectDialog.close());
  dom.connectDialog.addEventListener('close', () => {
    // Never leave a pairing code on screen behind a closed dialog.
    if (!dom.pairingRow.classList.contains('hidden')) togglePairing();
    deps.onAgentsChanged?.();
  });
  dom.btnRefresh.addEventListener('click', async () => {
    dom.btnRefresh.disabled = true;
    await refreshStatus({ fresh: true }).catch(() => {});
    renderConnect();
    dom.btnRefresh.disabled = false;
    deps.showToast('Agent status refreshed');
  });
  dom.btnRunSetup.addEventListener('click', async () => {
    await saveSetup({ reset: true });
    openWizard();
  });
  dom.btnSyncMcp.addEventListener('click', () => syncMcp());
  dom.btnUnsyncMcp.addEventListener('click', () => syncMcp({ unregister: true }));
  dom.btnShowPairing.addEventListener('click', togglePairing);
  dom.btnUpdateClis.addEventListener('click', updateClis);

  return { openWizard, openConnect, maybeStartFirstRun, runSyncMcp };
}
