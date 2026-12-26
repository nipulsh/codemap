/**
 * Keeps credentials out of summaries. Summaries are meant to be read and
 * shared, so anything that looks like a secret value is masked, and files
 * that exist to hold secrets show no content at all.
 */

export const MASK = '•••';

/** Words that make a key name a secret (`DB_PASSWORD`, `authToken`, `api-key`). */
const SECRET_WORDS = new Set([
  'password', 'passwd', 'pwd', 'pass', 'passphrase', 'secret', 'secrets', 'token', 'auth', 'authtoken',
  'credential', 'credentials', 'apikey', 'privatekey', 'accesskey', 'secretkey', 'clientsecret',
]);
const SECRET_PAIRS = new Set(['api key', 'access key', 'private key', 'secret key', 'client secret', 'auth token', 'session key']);

function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

export function isSecretKey(key: string): boolean {
  const w = words(key);
  for (let i = 0; i < w.length; i++) {
    if (SECRET_WORDS.has(w[i]) || (i + 1 < w.length && SECRET_PAIRS.has(`${w[i]} ${w[i + 1]}`))) {
      return true;
    }
  }
  return false;
}

/** Vendor token shapes: Stripe, OpenAI, GitHub, Slack, AWS, npm, Google, JWT. */
const TOKEN_PATTERNS: RegExp[] = [
  /\b[sprk]k_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bnpm_[A-Za-z0-9]{30,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
];

/**
 * Long random-looking strings: ≥ 32 characters with upper case, lower case and
 * a digit, and no lower-case run of 6+ letters (which would be a word, as in a
 * path). Hex hashes (no upper case) are kept.
 */
function looksRandom(s: string): boolean {
  if (s.length < 32) {
    return false;
  }
  const upper = (s.match(/[A-Z]/g) ?? []).length;
  const lower = (s.match(/[a-z]/g) ?? []).length;
  const digits = (s.match(/[0-9]/g) ?? []).length;
  return upper >= 2 && lower >= 2 && digits >= 1 && !/[a-z]{6,}/.test(s);
}

/** Masks secret-looking values in free text; ordinary text is returned unchanged. */
export function redactSecrets(text: string): string {
  if (!text) {
    return text;
  }
  let out = text;
  // scheme://user:password@host
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]+)(@)/gi, `$1${MASK}$3`);
  // --password value / --token=value
  out = out.replace(/(--?([A-Za-z][\w-]*))(=|\s+)("[^"]*"|'[^']*'|[^\s"']+)/g, (m, flag: string, name: string, sep: string) =>
    isSecretKey(name) ? `${flag}${sep}${MASK}` : m,
  );
  // KEY=value, key: value, "key": "value"
  out = out.replace(
    /(?<![A-Za-z0-9_])(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"',;]+)/g,
    (m, q: string, key: string, sep: string, value: string) => (isSecretKey(key) && value !== MASK ? `${q}${key}${q}${sep}${MASK}` : m),
  );
  for (const re of TOKEN_PATTERNS) {
    out = out.replace(re, MASK);
  }
  out = out.replace(/[A-Za-z0-9+/=_-]{32,}/g, (m) => (looksRandom(m) ? MASK : m));
  return out;
}

/** Files that exist to hold secrets: their content is never summarized. */
export function isSensitiveFileName(fileName: string): boolean {
  const n = fileName.toLowerCase();
  return (
    /(^|[._-])(secrets?|passwords?|passwd|credentials?|tokens?)([._-]|$)/.test(n) ||
    /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/.test(n) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(n) ||
    /^(\.netrc|_netrc|\.pgpass|\.htpasswd|\.git-credentials|\.dockercfg)$/.test(n)
  );
}

/** Text that contains a private key block. */
export function containsPrivateKey(text: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/.test(text.slice(0, 2_000_000));
}
