/**
 * safety.ts — Exfiltration backstop.
 *
 * Deep Research sends the query (and any URLs) to Google AND lets the agent
 * browse the public web. That combination is exactly the shape of a data-
 * exfiltration path, so we refuse to forward text that looks like it contains
 * live credentials.
 *
 * This is a HEURISTIC, not a guarantee. It catches high-confidence secret
 * formats; it cannot catch a proprietary algorithm pasted as prose. The real
 * control is the routing skill telling Claude not to paste sensitive material.
 */

interface SecretPattern {
  name: string;
  regex: RegExp;
}

// High-precision patterns only. Each has a distinctive prefix/structure so
// false positives on ordinary code or prose are rare.
const SECRET_PATTERNS: SecretPattern[] = [
  { name: "AWS access key id", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: "Google API key", regex: /\bAIza[0-9A-Za-z_\-]{35}\b/ },
  { name: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Stripe secret key", regex: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { name: "OpenAI/Anthropic-style key", regex: /\bsk-(?:ant-)?[A-Za-z0-9_\-]{20,}\b/ },
  {
    name: "PEM private key block",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
  },
  // Medium precision: an explicit secret assignment with a quoted value.
  {
    name: "inline secret assignment",
    regex: /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token)\s*[:=]\s*["'][^"']{8,}["']/i,
  },
];

export interface ScanResult {
  clean: boolean;
  categories: string[];
}

export function scanForSecrets(text: string): ScanResult {
  const hits = new Set<string>();
  for (const { name, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) hits.add(name);
  }
  return { clean: hits.size === 0, categories: [...hits] };
}

/**
 * Throws if `text` appears to contain secrets, unless the caller explicitly
 * passed `allow = true`. The error names categories, never the matched values.
 */
export function assertNoSecrets(text: string, allow: boolean): void {
  if (allow) return;
  const { clean, categories } = scanForSecrets(text);
  if (clean) return;
  throw new Error(
    `Refusing to send this to Gemini: it appears to contain ${categories.join(
      ", ",
    )}. Deep Research transmits the query to Google and browses the web, so ` +
      `credentials could leak. Remove the secret, or pass allow_sensitive=true ` +
      `only if you are certain the content is safe to share.`,
  );
}
