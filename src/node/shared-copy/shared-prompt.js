// What the runs of a card are told about the shared copy.

/** @typedef {import('./shared-copies.js').SharedBrief} SharedBrief */

const SHOWN = 40;

function listed(lines) {
  return lines.length > SHOWN ? [...lines.slice(0, SHOWN), `- and ${lines.length - SHOWN} more`] : lines;
}

/**
 * The working directory of a card in the shared copy, in place of the text about an isolated worktree.
 * @param {SharedBrief} brief
 * @returns {string}
 */
export function sharedCopyHint(brief) {
  return [
    `\n\nWorking directory: ${brief.path}`,
    `This is a SHARED Git checkout on branch \`${brief.branch}\` (it returns to \`${brief.baseRef}\`). Runs of other cards change files here at the same time.`,
    ...(brief.baseGap ? [`${brief.baseGap} Read a newer file with \`git show ${brief.baseName}:<file>\`, and say in your answer if this task depends on it.`] : []),
    ...(brief.baseNote ? [`Base of the copy: ${brief.baseNote}. Say in your answer if this task depends on newer work.`] : []),
    'This project works in one shared copy on purpose. It replaces any general rule to make a branch, a worktree or a clean checkout for a task.',
    ...(brief.held.length ? ['Files this card holds:', ...listed(brief.held.map(file => `- ${file}`))]
      : [brief.reportOnly ? 'This card delivers a report and holds no file. Change no file of the project, also not with a script, and write only to '
        + `\`${brief.folder}/\`. A project file that changes during the run is reported and not delivered.` : 'This card holds no file now.']),
    ...(brief.foreign.length ? [
      'Changed files of other cards, not part of this task:',
      ...listed(brief.foreign.map(({ path, cardId }) => `- ${path} (${cardId ?? 'held by no card'})`)),
    ] : []),
    ...brief.merge.flatMap(({ branch, paths }) => [
      `Earlier edits of this card were saved on branch \`${branch}\`, and these files could not come back, mostly because they changed since. Read them with \`git show ${branch}:<file>\` and merge them by editing: ${paths.join(', ')}`,
    ]),
  ].join('\n');
}

/**
 * Rules of every run that works in the shared copy, also of one that continues a session.
 * @param {{ cardId: string, folder: string }} card
 * @returns {string}
 */
export function sharedCopyRules({ cardId, folder }) {
  return [
    'Rules of the shared copy:',
    `- Change only files this card holds. For another file call workflow_board action=claim_files with cardId=${cardId} and files. `
      + 'If another card holds it, finish what you can without it and name the file in your answer. Do not wait in a loop. '
      + 'The run of a report card without files claims none: it names the file in its answer.',
    '- Hold a file many cards need as late as you can and keep the change small.',
    '- Do not run git commit, push, pull, merge, rebase, reset, stash, clean, restore, checkout, switch, add, rm, mv or apply, and install nothing: '
      + 'they change the files or packages of other cards. Undo your own edit by editing the file.',
    '- A failing check can come from an unfinished change of another card. Look at the file first, do not repair it, and say so in your answer.',
    `- Write temporary and output files to \`${folder}/\`. If a result of this task is a file Git ignores, name it in your final answer on its `
      + `own line \`OUTPUT_FILE: ${folder}/<file>\`, not in a code block, also files of earlier runs that still count. The host gives them to the `
      + 'audit and keeps them after it passed. Links, folders, hidden files, files over 64 MB, and files with keys or secrets are not accepted.',
  ].join('\n');
}

/**
 * How an auditor finds the change of the card among those of others.
 * @param {SharedBrief} brief
 * @returns {string[]}
 */
export function sharedAuditLines(brief) {
  let files = brief.held.map(file => `'${file.replaceAll('\'', '\'\\\'\'')}'`).join(' ');
  return [
    brief.commit ? `- The change of this card is commit ${brief.commit}: \`git show ${brief.commit}\`.`
      : files ? `- The change of this card is exactly: \`git diff HEAD -- ${files}\`, and new files among them. The commit will hold these files only.`
        : '- This card holds no changed file.',
    '- Other cards work in the same checkout. If this change needs an uncommitted change of another card, the verdict is FAIL: name the file and the card.',
    '- Name in your report which foreign changes were present when you ran a check. The combined state is tested again before it reaches the main branch.',
  ];
}

export const SHARED_PLAN_RULE = '- The cards of this project work in one shared copy at the same time. Give each execute card its exact files in '
  + '`files` (childItems, or claim_files for an existing card): the board holds them for the card until its commit, and a card without files cannot start, except '
  + 'one that only delivers a report (`metadata.deliverable` is `result`): it changes no project file and writes to its own folder. New files are '
  + 'named too; folders and patterns are not accepted. claim_files with replace=true sets a shorter list. Cut cards so that they do not need the same files; one that does waits for the commit of the '
  + 'other. A change of package.json and its lock file is a card of its own. Do not ask for a branch or a worktree per card. If a card must hand over '
  + 'files Git ignores, say in its plan which: the executor names each on an `OUTPUT_FILE:` line, and the host keeps them after the audit.';
