import { harvestExternalSessions } from './harvester.mjs';

export function createSessionWatcher(store, intervalSec = 30) {
  let timer = null;
  let lastScanAt = null;
  let lastSummary = {
    claudeCode: 0,
    claudeCowork: 0,
    codex: 0,
    antigravity: 0,
    geminiCli: 0,
    webBridge: 0,
    total: 0,
  };
  let active = false;

  function runScan() {
    try {
      const res = harvestExternalSessions(store);
      lastScanAt = new Date().toISOString();
      lastSummary = {
        claudeCode: res.claudeCode || 0,
        claudeCowork: res.claudeCowork || 0,
        codex: res.codex || 0,
        antigravity: res.antigravity || 0,
        geminiCli: res.geminiCli || 0,
        webBridge: res.webBridge || 0,
        total: res.total || 0,
      };
      return res;
    } catch {
      return { ...lastSummary, sessions: store.listExternalSessions(40) };
    }
  }

  return {
    start() {
      if (active) return;
      active = true;
      runScan();
      const ms = Math.max(10, Number(intervalSec) || 30) * 1000;
      timer = setInterval(runScan, ms);
      timer.unref?.();
    },
    stop() {
      active = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    triggerNow() {
      return runScan();
    },
    getStatus() {
      return { active, intervalSec, lastScanAt, ...lastSummary };
    },
  };
}
