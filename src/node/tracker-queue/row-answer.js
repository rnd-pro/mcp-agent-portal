// The orchestrator's last answer to the owner in the notification cell, below a question, a waiting note or a result.

// A sheet cell holds 50,000 characters; the rest is for the claim line of a shared cell.
const NOTE_LIMIT = 49_000;

function shortened(text, room) {
  if (text.length <= room) return text;
  return room > 1 ? `${text.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : '';
}

// A question, a waiting note or a result comes first, the answer to the owner below it in the room that is left.
export function noteWith(note, answerText = '') {
  let first = shortened(note ?? '', NOTE_LIMIT);
  let separator = first && answerText ? '\n\n' : '';
  let answer = shortened(answerText, NOTE_LIMIT - first.length - separator.length);
  return answer ? `${first}${separator}${answer}` : first;
}

export function isNewAnswer(entry, answer) {
  return Boolean(answer) && entry.answeredKey !== answer.key;
}

// The last answer to the owner with the cards whose question stood beside it, each with the owner's last reply then.
// A later reply on one of these cards ends the answer.
export function standingAnswer(entry, report, decision) {
  let { asking, replies = {} } = report;
  let isNew = isNewAnswer(entry, report.answer);
  let answerText = isNew ? report.answer.text : entry.answerText;
  let beside = Object.entries((!isNew && entry.answerBeside) || {});
  if (!answerText || beside.some(([cardId, reply]) => replies[cardId] && replies[cardId] !== reply)) {
    return {
      answerText: undefined,
      answerBeside: undefined,
    };
  }
  let cards = [
    ...beside.filter(([cardId]) => !asking || asking.includes(cardId)),
    ...(decision ? asking ?? [] : []).map(cardId => [cardId, replies[cardId] ?? '']),
  ];
  return {
    answerText,
    answerBeside: cards.length ? Object.fromEntries(cards) : undefined,
  };
}
