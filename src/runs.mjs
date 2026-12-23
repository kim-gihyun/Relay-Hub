// Work in progress belongs to the server, not to the window that started it. A window only
// watches: it can close, reload or switch chats, and come back to the same run later.

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // socket closed mid-write
  }
}

export class RunBusyError extends Error {
  constructor() {
    super('This chat is still working. Wait for it to finish, or press Stop first.');
    this.code = 'RUN_BUSY';
  }
}

export function createRunRegistry() {
  const active = new Map(); // missionId -> run

  function start(missionId) {
    if (active.has(missionId)) throw new RunBusyError();
    const controller = new AbortController();
    const watchers = new Set();
    let finish;
    const finished = new Promise((resolve) => {
      finish = resolve;
    });
    // What a window that joins late has to be told. Text of a reply is kept as one growing
    // piece, and everything about a reply is dropped once its saved version exists.
    let history = [];
    const textOf = new Map(); // streamId -> its history entry of type "chunk"

    const run = {
      missionId,
      startedAt: Date.now(),
      controller,
      signal: controller.signal,
      finished,
      agents: new Map(), // streamId -> agent id, for replies being written right now
      emit(event, data) {
        const id = data?.streamId;
        if (event === 'agent_start') run.agents.set(id, data.agent);
        if (event === 'chunk') {
          const entry = textOf.get(id);
          if (entry) entry.data.delta += data.delta;
          else {
            const fresh = { event, data: { ...data } };
            textOf.set(id, fresh);
            history.push(fresh);
          }
        } else if (event === 'agent_done' || event === 'agent_error') {
          run.agents.delete(id);
          textOf.delete(id);
          history = history.filter((h) => h.data?.streamId !== id);
          history.push({ event, data });
        } else if (!data?.ephemeral) {
          history.push({ event, data });
        }
        for (const res of watchers) writeSse(res, event, data);
      },
      /** Sends what happened so far, then everything that follows, to one window. */
      watch(res, { replay = true } = {}) {
        if (replay) for (const h of history) writeSse(res, h.event, h.data);
        watchers.add(res);
        res.on('close', () => watchers.delete(res));
      },
      end() {
        if (active.get(missionId) === run) active.delete(missionId);
        for (const res of watchers) res.end();
        watchers.clear();
        finish();
      },
    };
    active.set(missionId, run);
    return run;
  }

  return {
    start,
    get: (missionId) => active.get(missionId) || null,
    stop(missionId) {
      const run = active.get(missionId);
      if (run) run.controller.abort();
      return Boolean(run);
    },
    list: () =>
      [...active.values()].map((r) => ({
        missionId: r.missionId,
        startedAt: r.startedAt,
        agents: [...new Set(r.agents.values())],
        stopping: r.signal.aborted,
      })),
    /** Stops everything and waits briefly, so "stopped" replies are saved before exiting. */
    async stopAll(maxWaitMs = 2500) {
      const all = [...active.values()];
      for (const r of all) r.controller.abort();
      if (!all.length) return;
      let timer;
      await Promise.race([
        Promise.all(all.map((r) => r.finished)),
        new Promise((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
