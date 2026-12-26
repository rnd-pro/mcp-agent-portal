// Values the content rules find in code and docs that are private to no one: an address of the machine itself, a dot
// folder of the home folder (`~/.config`), and a path or link that has a placeholder where a name or an ID would be.
// Anything else stays a hit, also in a test file.

const VARIABLE = '\\$\\{[A-Za-z_$][\\w$.]{0,40}\\}';
const PLACE = `${VARIABLE}|<[a-z][a-z _-]{0,30}>|\\.\\.\\.`;
const USER = `(?:${PLACE}|\\*{1,2}|\\$USER(?:NAME)?|user|username|your[-_]?name|you|someone|somebody|example)(?=[/\\\\\\s"'\`()\\]},;:]|$)`;
const ID = `(?:${PLACE}|x{4,}|(?:your|example|document|doc|file|folder|share|project)[-_]?id|example)`;
const NIL_UUID = '0{8}-0{4}-[0-9]0{3}-[089ab]0{3}-0{11}[0-9a-f]';
const LINK_END = '(?=[\\s"\'`)\\],;]|$)';

const LOOPBACK = /(?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d/iy;
const PATH = new RegExp(`(?:(?:file://)?/(?:Users|home|Volumes)/|[A-Za-z]:\\\\{1,2}Users\\\\{1,2})${USER}`, 'iy');
// Some tools name a folder in there after the full path of a project, and that has the user in it.
const DOT_FOLDER = /~\/\.[a-z]{3}(?![^\s"'`]*-(?:Users|home)-)/iy;
const DOCUMENT = new RegExp('(?:(?:docs|drive)\\.google\\.com(?:/(?:document|spreadsheets|presentation|forms|file|drive|folders|d)){1,3}|notion\\.so)'
  + `/${ID}(?:/(?:edit|view|preview|copy))?${LINK_END}`, 'iy');
const SHARE = new RegExp(`(?:https?://[\\w.-]+)?/(?:p|share|chat|artifacts?|project|code)/(?:${ID}|${NIL_UUID})${LINK_END}`, 'iy');

const HARMLESS = {
  'local network address': LOOPBACK,
  'local home path': PATH,
  'local absolute path': PATH,
  'home folder path': DOT_FOLDER,
  'private document link': DOCUMENT,
  'private share link': SHARE,
};

/**
 * @param {string} label the rule that matched
 * @param {RegExpExecArray} match
 * @returns {number} how many characters from the start of the match are harmless; 0 for a real hit
 */
export function harmlessLength(label, match) {
  let pattern = HARMLESS[label];
  if (!pattern) return 0;
  // The rule for home paths begins with the character before the path.
  let before = label === 'local home path' ? match[1].length : 0;
  pattern.lastIndex = match.index + before;
  let value = pattern.exec(match.input)?.[0];
  return value ? before + value.length : 0;
}
