// Pure view state of a review set (no DOM, no engine): rows of the sidebar, the order for next and previous file,
// progress, the publication state of a round and comment anchors. Texts come through the `t` translator.

const HIDDEN_CATEGORIES = [
  'generated',
  'dependency',
  'build',
];

/**
 * @typedef {(key: string, params?: Record<string, unknown>) => string} Translate
 */

/**
 * @param {string} entryId
 * @param {string} path
 * @returns {string}
 */
export function reviewFileKey(entryId, path) {
  return JSON.stringify([
    entryId,
    path,
  ]);
}

/**
 * The file a review address names (`entry`, `file` and, for a per-commit view, `commit`), or null.
 * @param {Record<string, string>} query
 * @returns {{ key: string, commit: string }|null}
 */
export function readReviewSelection(query) {
  if (!query.entry || !query.file) return null;
  return {
    key: reviewFileKey(query.entry, query.file),
    commit: query.commit || '',
  };
}

/**
 * Route parameters of a selected review file; null values remove them.
 * @param {{ entryId: string, path: string, commit: string }|null} selection
 * @returns {{ entry: string|null, file: string|null, commit: string|null }}
 */
export function reviewSelectionParams(selection) {
  return {
    entry: selection?.entryId || null,
    file: selection?.path || null,
    commit: selection?.commit || null,
  };
}

/**
 * Whether an address shows this review set: the Changes section naming the set, or its card.
 * @param {{ panel: string, query: Record<string, string> }} route
 * @param {{ setId: string, cardId: string }|null} target
 * @returns {boolean}
 */
export function isReviewRoute(route, target) {
  if (!target || route.panel !== 'changes') return false;
  if (target.setId) return route.query.review === target.setId;
  return Boolean(target.cardId) && route.query.card === target.cardId;
}

/**
 * @param {string} sha
 * @returns {string}
 */
export function shortSha(sha) {
  return String(sha || '').slice(0, 7);
}

/**
 * @param {Iterable<{ hidden: string|null }>} files
 * @returns {{ total: number, generated: number, dependency: number, build: number }}
 */
export function countHiddenFiles(files) {
  let counts = {
    total: 0,
    generated: 0,
    dependency: 0,
    build: 0,
  };
  for (let file of files) {
    if (!file.hidden) continue;
    counts.total += 1;
    counts[file.hidden] += 1;
  }
  return counts;
}

/**
 * "2 hidden: 1 dependency, 1 build", or '' when nothing is hidden.
 * @param {{ total: number }} counts
 * @param {Translate} t
 * @returns {string}
 */
export function hiddenSummaryText(counts, t) {
  if (!counts.total) return '';
  let parts = HIDDEN_CATEGORIES.filter((category) => counts[category])
    .map((category) => t(`review.hidden.${category}`, {
      count: counts[category],
    }));
  return t('review.hidden', {
    total: counts.total,
    parts: parts.join(', '),
  });
}

/**
 * @param {object} file
 * @param {Translate} t
 * @returns {string}
 */
function fileNote(file, t) {
  let notes = [];
  if (file.viewedStale) notes.push(t('review.changedSinceViewed'));
  else if (file.sinceLastReview) notes.push(t('review.newSinceReview'));
  if (file.excludedBy?.length) {
    notes.push(t('review.alsoExcluded', {
      commits: file.excludedBy.map((commit) => commit.short).join(', '),
    }));
  }
  if (file.comments?.open) {
    notes.push(t('review.openComments', {
      count: file.comments.open,
    }));
  }
  return notes.join('; ');
}

/**
 * @param {object} entry
 * @param {object} file
 * @param {string} selectedKey
 * @param {Translate} t
 */
export function fileRow(entry, file, selectedKey, t) {
  let key = reviewFileKey(entry.id, file.path);
  let slash = file.path.lastIndexOf('/');
  return {
    key,
    path: file.path,
    name: slash >= 0 ? file.path.slice(slash + 1) : file.path,
    folder: slash >= 0 ? file.path.slice(0, slash) : '',
    status: file.submodule ? 'typechange' : file.status,
    viewed: Boolean(file.viewed),
    viewedLabel: t('review.viewedFile', {
      path: file.path,
    }),
    note: fileNote(file, t),
    touchedText: file.touchedBy?.length ? t('review.touchedBy', {
      commits: file.touchedBy.map((commit) => commit.short).join(', '),
    }) : '',
    additionsText: Number.isInteger(file.additions) && file.additions ? `+${file.additions}` : '',
    deletionsText: Number.isInteger(file.deletions) && file.deletions ? `-${file.deletions}` : '',
    attention: Boolean(file.viewedStale || file.excludedBy?.length),
    isActive: key === selectedKey,
  };
}

/**
 * @param {object} entry
 * @param {Translate} t
 * @returns {string}
 */
export function entryKindText(entry, t) {
  if (entry.kind === 'worktree') return t('review.entry.worktree');
  return t(entry.kind === 'submodule' ? 'review.entry.submodule' : 'review.entry.repository');
}

/**
 * The sidebar view of every entry: commits, visible files and the collapsed group of hidden files.
 * @param {object} listing the server's review set description
 * @param {{ sinceOnly: boolean, selectedKey: string, t: Translate }} options
 */
export function entryViews(listing, { sinceOnly, selectedKey, t }) {
  return (listing?.entries || []).map((entry) => {
    let files = sinceOnly ? entry.files.filter((file) => file.sinceLastReview) : entry.files;
    let shown = files.filter((file) => !file.hidden);
    let hidden = files.filter((file) => file.hidden);
    let unavailable = entry.available === false ? t(`review.entry.unavailable.${entry.reason}`) : '';
    return {
      entryId: entry.id,
      title: entry.label,
      kindText: entryKindText(entry, t),
      rangeText: t('review.entry.range', {
        base: shortSha(entry.base),
        head: entry.head === 'worktree' ? entry.head : shortSha(entry.head),
      }),
      noticeText: unavailable || (files.length ? '' : t('review.entry.noFiles')),
      commits: entry.commits.map((commit) => ({
        entryId: entry.id,
        sha: commit.sha,
        short: commit.short,
        subject: commit.subject,
        included: commit.included,
        reason: commit.reason || '',
        includeLabel: t('review.commit.include', {
          commit: commit.short,
        }),
        reasonLabel: t('review.commit.reason', {
          commit: commit.short,
        }),
      })),
      hasCommits: entry.commits.length > 0,
      files: shown.map((file) => fileRow(entry, file, selectedKey, t)),
      hiddenFiles: hidden.map((file) => fileRow(entry, file, selectedKey, t)),
      hiddenText: hiddenSummaryText(countHiddenFiles(hidden), t),
    };
  });
}

/**
 * Keys in the order next and previous file walk them: visible files of every entry, then hidden files when their
 * group is open.
 * @param {ReturnType<typeof entryViews>} views
 * @param {Set<string>} openHidden entry ids whose hidden group is open
 * @returns {string[]}
 */
export function navigationKeys(views, openHidden = new Set()) {
  return views.flatMap((view) => [
    ...view.files,
    ...(openHidden.has(view.entryId) ? view.hiddenFiles : []),
  ].map((row) => row.key));
}

/**
 * @param {string[]} keys
 * @param {string} current
 * @param {number} step 1 or -1
 * @returns {string|null} no wrap at either end
 */
export function stepKey(keys, current, step) {
  if (!keys.length) return null;
  let index = keys.indexOf(current);
  if (index < 0) return step > 0 ? keys[0] : keys[keys.length - 1];
  return keys[index + step] ?? null;
}

/**
 * @param {number} count number of changes in the shown diff
 * @param {number} current index, -1 before the first
 * @param {number} step 1 or -1
 * @returns {number|null}
 */
export function stepChange(count, current, step) {
  let next = current + step;
  if (!count || next < 0 || next >= count) return null;
  return next;
}

/**
 * @param {object} listing
 * @param {boolean} sinceOnly
 * @returns {{ viewed: number, total: number }}
 */
export function progressOf(listing, sinceOnly = false) {
  let files = (listing?.entries || []).flatMap((entry) => entry.files)
    .filter((file) => !sinceOnly || file.sinceLastReview);
  return {
    viewed: files.filter((file) => file.viewed).length,
    total: files.length,
  };
}

/**
 * The latest submitted round and how its publication stands, or null before the first submit.
 * @param {Array<object>} rounds
 * @returns {{ number: number, decision: string, state: string, reason: string, link: string }|null}
 */
export function latestPublication(rounds = []) {
  let round = rounds.filter((item) => item.status === 'submitted').at(-1);
  if (!round) return null;
  let publication = round.publication || {};
  return {
    number: round.number,
    decision: round.decision,
    state: publication.status || 'not_published',
    reason: publication.reason || '',
    link: publication.link || '',
  };
}

/**
 * @param {object|null} publication from latestPublication
 * @param {Translate} t
 * @returns {string}
 */
export function publicationText(publication, t) {
  if (!publication) return '';
  if (publication.state === 'published') {
    return t('review.publication.published', {
      number: publication.number,
    });
  }
  return t('review.publication.notPublished', {
    number: publication.number,
    reason: t(`review.publication.reason.${publication.reason || 'unreachable'}`),
  });
}

/**
 * @param {{ path: string, side: string, startLine: number, endLine: number }} comment
 * @param {Translate} t
 * @returns {string}
 */
export function commentAnchorText(comment, t) {
  let lines = comment.startLine === comment.endLine
    ? t('review.comment.lines', {
      start: comment.startLine,
    })
    : t('review.comment.linesRange', {
      start: comment.startLine,
      end: comment.endLine,
    });
  if (comment.side === 'original') {
    lines = t('review.comment.baseSide', {
      lines,
    });
  }
  return `${comment.path}, ${lines}`;
}

/**
 * The comment rows of one file.
 * @param {Array<object>} comments
 * @param {number} openRound
 * @param {Translate} t
 */
export function commentRows(comments, openRound, t) {
  return comments.map((comment) => {
    let note = '';
    if (comment.state === 'outdated') {
      note = comment.suggestedLine ? t('review.comment.suggested', {
        line: comment.suggestedLine,
      }) : t('review.comment.noMatch');
    }
    if (comment.state === 'orphaned') note = t('review.comment.orphanedNote');
    let excerpt = comment.state === 'outdated' || comment.state === 'orphaned' ? (comment.excerpt?.lines || []).join('\n') : '';
    return {
      id: comment.id,
      anchorText: commentAnchorText(comment, t),
      roundText: t('review.comment.round', {
        number: comment.round,
      }),
      state: comment.state,
      stateText: t(`review.comment.state.${comment.state}`),
      body: comment.body,
      note,
      excerpt,
      hasExcerpt: Boolean(excerpt),
      canResolve: comment.state !== 'resolved',
      canRemove: comment.round === openRound && comment.state !== 'resolved',
    };
  });
}
