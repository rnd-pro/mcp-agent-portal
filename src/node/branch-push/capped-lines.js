const LINES = 10;

/**
 * @param {string[]} lines
 * @returns {string[]} at most ten; the last one counts the rest
 */
export function cappedLines(lines) {
  return lines.length > LINES ? [...lines.slice(0, LINES - 1), `- and ${lines.length - LINES + 1} more`] : lines;
}
