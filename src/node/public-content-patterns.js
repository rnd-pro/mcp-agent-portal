// Content that never belongs in published text, shared by the writers of public files.
export const PUBLIC_CONTENT_PATTERNS = [
  {
    label: 'private key material',
    pattern: /-----BEGIN (?:RSA |DSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/i,
  },
  {
    label: 'bearer token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  },
  {
    label: 'basic credentials',
    pattern: /\bAuthorization["']?\s*[:=]\s*["'`]?Basic\s+[A-Za-z0-9+/=]{8,}/i,
  },
  {
    label: 'password in an address',
    pattern: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^/\s:@"'`<>]{1,100}:[^/\s@"'`<>]{1,200}@/i,
  },
  {
    // Any longer value with a digit, except a name: words and short numbers joined by . _ - / or a member of `this`.
    label: 'token assignment',
    pattern: /\b(?:[a-z0-9]{1,30}[_-]){0,3}token["']?\s*[:=]\s*["']?(?!this\.|(?=[\d._/-]{0,60}[a-z])[._/-]{0,8}(?:[a-z]{1,60}|\d{1,4})(?:[._/-]{1,8}(?:[a-z]{1,60}|\d{1,4})){0,60}(?![\w.~+/=-]))(?=[\w.~+/=-]{0,200}\d)[\w.~+/=-]{20,}/i,
  },
  {
    label: 'secret assignment',
    pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|private[_-]?key|secret)\b\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{16,}/i,
  },
  {
    // Prefixed and JSON names too; the digit tells a value from an expression or a label in code.
    label: 'secret assignment',
    pattern: /\b_?(?:[a-z0-9]{1,30}[_-]){0,3}(?:api[_-]?key|(?:access|auth|refresh)[_-]?token|password|private[_-]?key|secret[_-]?access[_-]?key|(?:client[_-]?)?secret)["']?\s*[:=]\s*(?:"(?=[^"\s]{0,200}\d)[^"\s]{8,}"|'(?=[^'\s]{0,200}\d)[^'\s]{8,}'|(?=[\w.~+/=-]{0,200}\d)[\w.~+/=-]{16,})/i,
  },
  {
    label: 'local home path',
    pattern: /(^|[\s"'`(])(?:\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Za-z]:\\Users\\[^\\/\s]+)/,
  },
];
