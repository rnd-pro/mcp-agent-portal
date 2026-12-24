/** Largest file the Portal stores for a card. */
export const STORED_FILE_MEGABYTES = 64;

/**
 * What an agent is told about a file above a limit: who refused it, the limit, and the way that is open.
 * @param {object} refusal
 * @param {string} refusal.what the file or result
 * @param {string} refusal.component who refused it
 * @param {string|null} refusal.limit null when the component does not state it
 * @returns {string}
 */
export function tooLargeText({ what, component, limit }) {
  return `[Too large] ${what} was refused by ${component}. Limit: ${limit ?? 'not stated in its answer'}. `
    + 'Another tool for the same file will not help. Say so in your answer and ask the owner to hand the file over: '
    + 'the owner puts it into a folder below the project\'s managed artifacts and adds that folder to the card (readFolders).';
}
