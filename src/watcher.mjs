import { Worker } from 'node:worker_threads';
import { harvestExternalSessions } from './harvester.mjs';

const EMPTY = { claudeCode: 0, claudeCowork: 0, codex: 0, antigravity: 0, geminiCli: 0, webBridge: 0, total: 0 };

/** Imports the chats of other apps now and then. `threaded` needs the default database. */
export function createSessionWatcher(store, intervalSec = 30, { threaded = false } = {}) {
  let timer = null;
  let lastScanAt = null;
  let lastSummary = { ...EMPTY };
  let active = false;
  let worker = null;
  let scanning = null;

  function record(res) {
    lastScanAt = new Date().toISOString();
    lastSummary = Object.fromEntries(Object.keys(EMPTY).map((key) => [key, res[key] || 0]));
  }

  function scanInWorker() {
    return new Promise((resolve, reject) => {
      if (!worker) {
        worker = new Worker(new URL('./harvest-worker.mjs', import.meta.url));
        worker.unref();
      }
      const w = worker;
      const done = (fn, value) => {
        w.off('message', onMessage);
        w.off('error', onError);
        w.off('exit', onExit);
        fn(value);
      };
      const onMessage = (msg) => (msg.error ? done(reject, new Error(msg.error)) : done(resolve, msg.counts));
      const onError = (err) => {
        worker = null; // a fresh one is started for the next scan
        done(reject, err);
      };
      const onExit = () => onError(new Error('The scan was stopped.'));
      w.on('message', onMessage);
      w.on('error', onError);
      w.on('exit', onExit);
      w.postMessage('scan');
    });
  }

  function runScan() {
    scanning ??= (async () => {
      try {
        record(threaded ? await scanInWorker() : harvestExternalSessions(store));
      } catch {
        // keep the last result; the next scan tries again
      } finally {
        scanning = null;
      }
      return { ...lastSummary, sessions: store.listExternalSessions(80) };
    })();
    return scanning;
  }

  return {
    start() {
      if (active) return;
      active = true;
      runScan();
      timer = setInterval(runScan, Math.max(10, Number(intervalSec) || 30) * 1000);
      timer.unref?.();
    },
    stop() {
      active = false;
      clearInterval(timer);
      timer = null;
      worker?.terminate();
      worker = null;
    },
    triggerNow: runScan,
    getStatus() {
      return { active, intervalSec, lastScanAt, ...lastSummary };
    },
  };
}
