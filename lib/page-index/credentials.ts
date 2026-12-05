// One screen for every stored text: native .rm text, OCR and vision summary.
const CRED_PATTERNS = [
  /\b(?:password|passwd|pwd|pw|pin|passcode|passphrase|pass)\b(?:\s*[:=]|\s+-|\s+is\b)\s*\S+/i,
  // No separator ("Pass hunter2", "PIN 4821", "wifi: Sunny-Day-42"): only a
  // value with a digit or symbol.
  /\b(?:password|passwd|pwd|pw|pin|passcode|pass|wi-?fi)(?:\s*[:=]\s*|\s+)(?=\S*[\d!@#$%^&*])\S{4,}/i,
  /(?:token|secret|api[_ -]?key)\s*[:=]\s*\S+/i,
  /\b(?:token|secret(?:\s+key)?|api[_ -]?key)\s+(?=\S*\d)\S{6,}/i,
  /\bbearer\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/i,
  // Bearer token without digits: mixed case or a token symbol, unlike prose.
  /\b(?:Bearer|bearer|BEARER)\s+(?=[A-Za-z._~+/=-]*(?:[a-z][A-Z]|[._~+/=]))[A-Za-z._~+/=-]{12,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[0-9]{13,19}\b/,
  // Card numbers written in groups: 4-4-4-4(-3) and Amex 4-6-5.
  /\b[0-9]{4}(?:[ -][0-9]{4}){3}(?:[ -]?[0-9]{1,3})?\b/,
  /\b[0-9]{4}[ -][0-9]{6}[ -][0-9]{5}\b/,
  /\b[0-9]{3}[- ][0-9]{2}[- ][0-9]{4}\b/,
];

export function hasCredentials(text: string): boolean {
  return CRED_PATTERNS.some((pattern) => pattern.test(text));
}
