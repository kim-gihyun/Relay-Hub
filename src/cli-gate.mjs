// Keeps an agent CLI from being used and replaced at the same time.
//
// Updating a CLI takes npm up to a minute, and for part of that time the program on disk is
// missing or only half written. Starting it then fails with a bare "spawn UNKNOWN". So:
//   * anything that starts a CLI (a chat, a sign-in, a status check) is a "use". Uses can
//     overlap each other, and wait while that CLI is being installed or updated;
//   * an install or update is "maintenance". It is refused while the CLI is in use, because
//     Windows cannot replace a running program, and the agent would lose its work if it could.
// Each agent has its own gate, so updating one never holds up another.

// A status check is a "brief" use: an update waits the second it takes instead of being refused.

const gates = new Map(); // agentId -> { users, brief: Set<Promise>, maintenance: { kind, done } | null }

function gateFor(agentId) {
  let gate = gates.get(agentId);
  if (!gate) {
    gate = { users: 0, brief: new Set(), maintenance: null };
    gates.set(agentId, gate);
  }
  return gate;
}

/** { inUse, maintenance } where maintenance is 'install' | 'update' | null. */
export function cliGateStatus(agentId) {
  const gate = gateFor(agentId);
  return { inUse: gate.users > 0, maintenance: gate.maintenance?.kind || null };
}

function untilDoneOrAborted(done, signal) {
  if (!signal) return done;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('Aborted'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    done.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/** Runs `fn` while the CLI is guaranteed to stay in place. Waits for a running install/update. */
export async function withCliUse(agentId, fn, { signal = null, onWait = null, brief = false } = {}) {
  const gate = gateFor(agentId);
  let told = false;
  while (gate.maintenance) {
    if (!told) {
      told = true;
      onWait?.(gate.maintenance.kind);
    }
    await untilDoneOrAborted(gate.maintenance.done, signal);
  }
  if (brief) {
    const run = Promise.resolve().then(fn);
    const settled = run.then(() => {}, () => {});
    gate.brief.add(settled);
    try {
      return await run;
    } finally {
      gate.brief.delete(settled);
    }
  }
  gate.users += 1;
  try {
    return await fn();
  } finally {
    gate.users -= 1;
  }
}

/** Runs `fn` with the CLI to itself. Throws an error with code CLI_BUSY when it is in use. */
export async function withCliMaintenance(agentId, kind, fn) {
  const gate = gateFor(agentId);
  while (gate.maintenance) await gate.maintenance.done;
  if (gate.users > 0) {
    const err = new Error('This agent is working right now. Try again when it has finished.');
    err.code = 'CLI_BUSY';
    throw err;
  }
  let release;
  gate.maintenance = { kind, done: new Promise((r) => (release = r)) };
  try {
    await Promise.all(gate.brief);
    return await fn();
  } finally {
    gate.maintenance = null;
    release();
  }
}
