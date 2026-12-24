/**
 * The directories a delegation passes besides the folder of the card's own stored results, which every working run gets.
 * @param {{read_dirs?: string[]}} call
 * @returns {string[]}
 */
export function otherReadDirs(call) {
  return (call.read_dirs ?? []).filter(dir => !dir.endsWith('+results'));
}
