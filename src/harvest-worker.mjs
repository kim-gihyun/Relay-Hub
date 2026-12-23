// Scans the other apps' chats on its own thread, so replies keep streaming while it reads.
import { parentPort } from 'node:worker_threads';
import { openDb } from './db.mjs';
import { harvestExternalSessions } from './harvester.mjs';

const store = openDb();
parentPort.on('message', () => {
  try {
    const { sessions, ...counts } = harvestExternalSessions(store);
    parentPort.postMessage({ counts });
  } catch (err) {
    parentPort.postMessage({ error: String(err?.message || err) });
  }
});
