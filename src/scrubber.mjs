const SECRET_PATTERNS = [
  { name: 'ANTHROPIC_KEY', regex: /\bsk-ant-[a-zA-Z0-9_-]{20,}\b/g },
  { name: 'OPENAI_KEY', regex: /\bsk-(?:proj-|svcacct-)?[a-zA-Z0-9_-]{20,}\b/g },
  { name: 'GOOGLE_API_KEY', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'GITHUB_TOKEN', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{30,}\b/g },
  { name: 'AWS_ACCESS_KEY', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'SLACK_TOKEN', regex: /\bxox[baprs]-[0-9A-Za-z-]{15,}\b/g },
  { name: 'PRIVATE_KEY_BLOCK', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: 'BEARER_TOKEN', regex: /(Bearer\s+)[A-Za-z0-9._-]{24,}/gi, keepPrefix: true },
];

export function scrubSecrets(text) {
  if (!text || typeof text !== 'string') {
    return { text: text || '', redactedCount: 0, types: [] };
  }
  let output = text;
  let redactedCount = 0;
  const types = new Set();

  for (const rule of SECRET_PATTERNS) {
    output = output.replace(rule.regex, (match, prefix) => {
      redactedCount += 1;
      types.add(rule.name);
      if (rule.keepPrefix && prefix) {
        return `${prefix}[REDACTED_${rule.name}]`;
      }
      return `[REDACTED_${rule.name}]`;
    });
  }

  return { text: output, redactedCount, types: [...types] };
}

export function scrubObject(obj) {
  let totalRedactions = 0;
  const types = new Set();

  function walk(val) {
    if (typeof val === 'string') {
      const res = scrubSecrets(val);
      totalRedactions += res.redactedCount;
      for (const t of res.types) types.add(t);
      return res.text;
    }
    if (Array.isArray(val)) return val.map(walk);
    if (val && typeof val === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = walk(v);
      }
      return out;
    }
    return val;
  }

  return { value: walk(obj), redactedCount: totalRedactions, types: [...types] };
}
