// Content that never belongs in published text, shared by the writers of public files.
export const PUBLIC_CONTENT_PATTERNS = [
  {
    label: 'private key material',
    pattern: /-----BEGIN (?:RSA |DSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/i,
  },
  {
    label: 'bearer token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  },
  {
    label: 'secret assignment',
    pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|private[_-]?key|secret)\b\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{16,}/i,
  },
  {
    // Prefixed and JSON names too; the digit tells a value from an expression or a label in code.
    label: 'secret assignment',
    pattern: /\b(?:[a-z0-9]{1,30}[_-]){0,3}(?:api[_-]?key|(?:access|auth|refresh)[_-]?token|password|private[_-]?key|(?:client[_-]?)?secret)["']?\s*[:=]\s*(?:"(?=[^"\s]*\d)[^"\s]{8,}"|'(?=[^'\s]*\d)[^'\s]{8,}'|(?=[\w.~+/=-]*\d)[\w.~+/=-]{16,})/i,
  },
  {
    label: 'local home path',
    pattern: /(^|[\s"'`(])(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Za-z]:\\Users\\[^\\/\s]+)/,
  },
];
