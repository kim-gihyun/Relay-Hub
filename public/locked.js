// Shown instead of the app when this browser has no Relay session yet.
// The launcher normally signs the window in by itself; this form is the manual fallback.
try {
  const theme = localStorage.getItem('relay-theme-v2');
  if (theme === 'dark' || theme === 'light') document.documentElement.setAttribute('data-theme', theme);
} catch {
  // storage unavailable: the page follows the system theme
}

const form = document.getElementById('unlock-form');
const input = document.getElementById('unlock-token');
const status = document.getElementById('unlock-status');
const button = form?.querySelector('button[type="submit"]');

form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = input.value.trim();
  if (!token) {
    status.textContent = 'Paste the access key first.';
    input.focus();
    return;
  }
  button.disabled = true;
  status.textContent = 'Checking…';
  try {
    const res = await fetch('/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (res.ok) {
      status.textContent = 'Unlocked. Opening Relay…';
      window.location.replace('/');
      return;
    }
    const data = await res.json().catch(() => ({}));
    status.textContent = data.error || 'That access key was not accepted.';
    input.select();
  } catch {
    status.textContent = 'Relay Hub is not answering. Start it and try again.';
  } finally {
    button.disabled = false;
  }
});

input?.focus();
