const MAX_ANCESTRY_DEPTH = 12;

/**
 * Whether a file is one of the folders or lies under one of them, up to a fixed depth of parents.
 * @param {string} id
 * @param {Set<string>} folders
 * @param {(fileId: string) => Promise<string[]>} parentsOf parent folder ids of a file
 * @returns {Promise<boolean>}
 */
export async function withinFolders(id, folders, parentsOf) {
  if (folders.has(id)) return true;
  let frontier = [id];
  let seen = new Set(frontier);
  for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && frontier.length; depth += 1) {
    let next = [];
    for (let item of frontier) {
      for (let parent of await parentsOf(item)) {
        if (folders.has(parent)) return true;
        if (!seen.has(parent)) {
          seen.add(parent);
          next.push(parent);
        }
      }
    }
    frontier = next;
  }
  return false;
}
