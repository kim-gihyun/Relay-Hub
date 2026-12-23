// Split work: one message that gives different agents different tasks.
//
//   Add login to the app.            <- shared goal (optional)
//   @claude build the API            <- one line per agent starts its task
//   @codex write the tests
//   @others review what they build   <- every connected agent without a task of its own
//
// This file has no dependencies and no DOM access: the browser uses it to preview a split
// while you type, and the server uses the very same rules to decide who gets what.

export const SPLIT_AGENTS = ['claude', 'codex', 'gemini'];
export const SPLIT_MAX_TASKS = 6;

const TARGET_ALIASES = {
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  codex: 'codex',
  chatgpt: 'codex',
  gpt: 'codex',
  gemini: 'gemini',
  antigravity: 'gemini',
  others: 'others',
  other: 'others',
  rest: 'others',
};

const SPLIT_COMMAND = /^\/(?:split|delegate)(?=$|\s)\s*([\s\S]*)$/i;
// Prefixes that already mean something else in Relay and therefore never start a split.
const OTHER_ROUTING_PREFIX = /^(?:\/|@(?:auto|all|compare)\b)/i;

const ASSIGNMENT = /^\s*@([a-z][a-z-]*)(?=$|[\s:,\-–—])\s*[:,\-–—]?\s*(.*)$/i;
// What an AI tends to wrap around the same line: list markers, bold, backticks.
const LIST_MARKER = /^\s*(?:[-*•+]|\d{1,2}[.)])\s+/;
const DECORATED_MENTION = /^(?:\*\*|__|`)+(@[a-z][a-z-]*)(?:\*\*|__|`)*/i;
const DECORATION_AFTER_NAME = /^(?:\*\*|__|`)?\s*[:,\-–—]?\s*(?:\*\*|__|`)?\s*/;

/** "@Antigravity" / "codex" -> 'gemini' / 'codex' / 'others', or null when it is not an agent name. */
export function resolveSplitTarget(name) {
  const key = String(name || '').trim().replace(/^@/, '').toLowerCase();
  return Object.hasOwn(TARGET_ALIASES, key) ? TARGET_ALIASES[key] : null;
}

function readAssignment(line, lenient) {
  let text = line;
  if (lenient) text = text.replace(LIST_MARKER, '').replace(DECORATED_MENTION, '$1');
  const match = ASSIGNMENT.exec(text);
  if (!match) return null;
  const target = resolveSplitTarget(match[1]);
  if (!target) return null;
  const rest = lenient ? match[2].replace(DECORATION_AFTER_NAME, '') : match[2];
  return { target, rest };
}

/**
 * Reads assignments out of free text. Returns { brief, tasks: [{ target, task }] } where `brief`
 * is whatever comes before the first assignment and `target` is an agent id or 'others'.
 *
 * `lenient` is for a plan written by an AI rather than typed by the person: list markers, bold
 * and code fences around the lines are ignored, and a blank line ends a task (so a closing
 * remark after the plan does not become part of the last task).
 */
export function parseSplitText(text, { lenient = false } = {}) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const briefLines = [];
  const tasks = [];
  let current = null;
  let closed = false;
  for (const line of lines) {
    if (lenient && /^\s*```/.test(line)) continue;
    const assignment = readAssignment(line, lenient);
    if (assignment) {
      current = { target: assignment.target, lines: [assignment.rest] };
      tasks.push(current);
      closed = false;
      continue;
    }
    if (!current) {
      briefLines.push(line);
      continue;
    }
    if (lenient) {
      if (!line.trim()) closed = true;
      if (closed) continue;
    }
    current.lines.push(line);
  }
  return {
    brief: briefLines.join('\n').trim(),
    tasks: tasks.map((t) => ({ target: t.target, task: t.lines.join('\n').trim() })),
  };
}

/**
 * Decides whether a message is a split.
 *   "/split …" (or "/delegate …")  -> always: { command: true, brief, tasks }. No tasks means
 *                                      "let the lead agent divide the job described in brief".
 *   no command                      -> only when it clearly is one: two or more filled-in tasks
 *                                      for two or more different recipients.
 * Anything else returns null and is routed the way it always was.
 */
export function detectSplit(prompt) {
  const text = String(prompt ?? '').trim();
  const command = SPLIT_COMMAND.exec(text);
  if (command) return { command: true, ...parseSplitText(command[1]) };
  if (OTHER_ROUTING_PREFIX.test(text)) return null;
  const parsed = parseSplitText(text);
  const recipients = new Set(parsed.tasks.map((t) => t.target));
  const complete = parsed.tasks.every((t) => t.task);
  if (parsed.tasks.length >= 2 && recipients.size >= 2 && complete) return { command: false, ...parsed };
  return null;
}

/**
 * Turns targets into real agents: [{ target, task }] -> [{ agent, task }].
 * '@others' becomes one task for every connected agent that has no task of its own. If there
 * is no such agent (one subscription, or everyone is already busy) the connected agent with
 * the fewest tasks takes it as an extra task. With nothing connected at all, the remaining
 * agent names are used so the preview still shows who would get it.
 */
export function assignSplitTasks(tasks, { connected = [] } = {}) {
  const live = SPLIT_AGENTS.filter((id) => connected.includes(id));
  const load = Object.fromEntries(SPLIT_AGENTS.map((id) => [id, 0]));
  for (const t of tasks) if (t.target !== 'others') load[t.target] += 1;
  const hasOwnTask = (id) => tasks.some((t) => t.target === id);

  const assigned = [];
  for (const t of tasks) {
    if (t.target !== 'others') {
      assigned.push({ agent: t.target, task: t.task });
      continue;
    }
    let recipients = (live.length ? live : SPLIT_AGENTS).filter((id) => !hasOwnTask(id));
    if (!recipients.length) {
      const pool = live.length ? live : SPLIT_AGENTS;
      recipients = [pool.reduce((least, id) => (load[id] < load[least] ? id : least), pool[0])];
    }
    for (const id of recipients) {
      load[id] += 1;
      assigned.push({ agent: id, task: t.task });
    }
  }
  return assigned;
}

/** Writes a split the way a person would type it (and the way parseSplitText reads it back). */
export function formatSplitText({ brief = '', tasks = [] } = {}) {
  const lines = tasks.map((t) => `@${t.target || t.agent} ${t.task}`);
  return [String(brief).trim(), lines.join('\n')].filter(Boolean).join('\n\n');
}
