import path from 'node:path';

const IMAGE_TYPES = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
};
const MEDIA_TYPES = {
  ...IMAGE_TYPES,
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
};
const PLAIN_TEXT = 'text/plain; charset=utf-8';
// The PDF viewer of the browser does not start in a sandbox. It runs scripts of a document outside the page's origin.
const UNSANDBOXED = new Set(['application/pdf']);

/**
 * @param {string} name
 * @returns {string|null} null for a file that is not an image
 */
export function imageType(name) {
  return IMAGE_TYPES[path.extname(name).toLowerCase()] ?? null;
}

function isText(bytes) {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends a file from outside the app. Nothing in it runs with the rights of the app: pages and scripts go out as plain
 * text, an image as an image in a sandbox, and an unknown type as a download.
 * @param {import('node:http').ServerResponse} res
 * @param {{ name: string, bytes: Buffer, download?: boolean }} file
 */
export function sendFile(res, { name, bytes, download = false }) {
  let type = MEDIA_TYPES[path.extname(name).toLowerCase()] ?? (isText(bytes) ? PLAIN_TEXT : null);
  let disposition = download || !type ? 'attachment' : 'inline';
  res.writeHead(200, {
    'Content-Type': type ?? 'application/octet-stream',
    'Content-Length': bytes.length,
    'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    ...(UNSANDBOXED.has(type) ? {} : {
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'",
    }),
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  });
  res.end(bytes);
}
