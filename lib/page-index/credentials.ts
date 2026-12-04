// Shared credential screening for native and OCR text
// Patterns: Bearer tokens, passwords, AWS keys, GitHub tokens, Slack tokens, JWT, SSH keys, PINs
const CRED_PATTERNS = [
  /Bearer\s+[A-Za-z0-9_\-+=.]+/i, // Bearer <space> token
  /\b(?:password|passwd|pwd|pw|pin|passcode)\s*[:=is]\s*\S+/i, // password variants with word boundary
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key
  /\b(?:ghp|github_pat)_[A-Za-z0-9_]{10,}\b/, // GitHub tokens
  /\bxox[bp]-[A-Za-z0-9_-]{10,}\b/, // Slack tokens
  /\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, // JWT
  /-----BEGIN[A-Z ]+PRIVATE KEY-----/, // PEM private keys
  /(?:token|secret|api[_-]?key)\s*[:=]\s*\S+/i, // generic secrets
];

export function hasCredentials(text: string): boolean {
  return CRED_PATTERNS.some((pattern) => pattern.test(text));
}
