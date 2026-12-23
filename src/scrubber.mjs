// Order matters: specific vendor formats first, generic shapes (JWT, KEY=value) last.
// This is best-effort pattern matching - it reduces accidental leaks, it cannot promise to
// catch every secret. See PRIVACY.md.
const SECRET_PATTERNS = [
  { name: 'ANTHROPIC_KEY', regex: /\bsk-ant-[a-zA-Z0-9_-]{20,}\b/g },
  { name: 'STRIPE_KEY', regex: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { name: 'OPENAI_KEY', regex: /\bsk-(?:proj-|svcacct-)?[a-zA-Z0-9_-]{20,}\b/g },
  { name: 'GOOGLE_API_KEY', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'GOOGLE_OAUTH_TOKEN', regex: /\bya29\.[A-Za-z0-9_-]{20,}/g },
  { name: 'GITHUB_TOKEN', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{30,}\b/g },
  { name: 'GITHUB_TOKEN', regex: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g },
  { name: 'HUGGINGFACE_TOKEN', regex: /\bhf_[A-Za-z0-9]{30,}\b/g },
  { name: 'NPM_TOKEN', regex: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: 'AWS_ACCESS_KEY', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  {
    name: 'AWS_SECRET_KEY',
    regex: /(aws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}/gi,
    keepPrefix: true,
  },
  { name: 'SLACK_TOKEN', regex: /\bxox[baprs]-[0-9A-Za-z-]{15,}\b/g },
  { name: 'PRIVATE_KEY_BLOCK', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  // A key block cut off by an excerpt limit has no END line: redact the key material that
  // follows the header (base64 lines only, so unrelated text after it is left intact).
  {
    name: 'PRIVATE_KEY_BLOCK',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:\s|\\[rn])+[A-Za-z0-9+/=]{16,})*/g,
  },
  { name: 'BEARER_TOKEN', regex: /(Bearer\s+)[A-Za-z0-9._~+/=-]{24,}/gi, keepPrefix: true },
  { name: 'JWT', regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // Secrets carried in a URL query string (?token=..., &access_token=..., signed URLs)
  {
    name: 'URL_TOKEN',
    regex:
      /([?&](?:access_token|refresh_token|id_token|token|api_?key|client_secret|secret|password|signature|sig)=)[A-Za-z0-9._~%+\/-]{16,}/gi,
    keepPrefix: true,
  },
  // scheme://user:password@host
  {
    name: 'URL_PASSWORD',
    regex: /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'<>]{1,80}:)[^\s@/"'<>]{3,}(?=@)/gi,
    keepPrefix: true,
  },
  // .env style assignments: UPPER_CASE names that end in a secret-ish word (API_KEY, TOKEN...).
  // Names like TOKEN_COUNT or MAX_TOKENS and purely numeric values are left alone.
  {
    name: 'SECRET_VALUE',
    regex:
      /(\b(?:[A-Z][A-Z0-9_]*)?(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY)(?:_?[0-9]+)?\s*[=:]\s*["']?)(?!\[REDACTED)(?=[^\s"'`]*[A-Za-z])[^\s"'`]{8,}/g,
    keepPrefix: true,
  },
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
