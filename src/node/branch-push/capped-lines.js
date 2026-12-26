const LINES = 10;
const NAME_LENGTH = 200;

/**
 * A file name for a line of a prompt or a return: quoted and cut, so that no name can start a line of its own.
 * @param {string} name
 * @returns {string}
 */
export function quotedName(name) {
  let text = JSON.stringify(name.length > NAME_LENGTH ? `${name.slice(0, NAME_LENGTH)}...` : name);
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => `\\u{${char.codePointAt(0).toString(16)}}`);
}

/**
 * @param {string[]} lines
 * @returns {string[]} at most ten; the last one counts the rest
 */
export function cappedLines(lines) {
  return lines.length > LINES ? [...lines.slice(0, LINES - 1), `- and ${lines.length - LINES + 1} more`] : lines;
}
