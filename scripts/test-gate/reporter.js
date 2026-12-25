// Test reporter of the gate: one JSON line when the whole run has ended, so a run that was cut off leaves none.

/** Failures of a parent that only repeat the failure of a child. */
const REPEATED = 'subtestsFailed';

/**
 * @param {AsyncIterable<{type: string, data: any}>} source
 */
export default async function* report(source) {
  let counts = {
    pass: 0,
    fail: 0,
    skip: 0,
    todo: 0,
  };
  let files = new Set();
  let skippedSuites = [];
  let failures = [];
  for await (let { type, data } of source) {
    // The summary of a file comes only when its process ended by itself with all tests done, and names the file itself:
    // a test can come from a helper.
    if (type === 'test:summary' && data.file) files.add(data.file);
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    let isSuite = data.details?.type === 'suite';
    let skipped = data.skip !== undefined && data.skip !== false;
    let todo = data.todo !== undefined && data.todo !== false;
    let test = {
      name: data.name,
      file: data.file ?? null,
    };
    if (isSuite && skipped) skippedSuites.push(test);
    if (type === 'test:fail' && !todo && data.details?.error?.failureType !== REPEATED) failures.push(test);
    if (isSuite) continue;
    if (skipped) counts.skip += 1;
    else if (todo) counts.todo += 1;
    else if (type === 'test:pass') counts.pass += 1;
    else counts.fail += 1;
  }
  yield `${JSON.stringify({
    counts,
    files: [...files],
    skippedSuites,
    failures,
  })}\n`;
}
