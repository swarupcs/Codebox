import { getStatusById, OUTPUT_LIMIT_EXCEEDED } from '../languages/index.js';

// All test cases of a submission together: the result is one Redis value
export const MAX_TOTAL_OUTPUT_KB = 16 * 1024;

const ACCEPTED = 3;
const WRONG_ANSWER = 4;
const TIME_LIMIT_EXCEEDED = 5;
const COMPILATION_ERROR = 6;

// Growing batches: a program that is wrong usually fails early, so it should
// not run all the remaining cases first.
const BATCH_SIZES = [10, 100];

// Batches from this size on are run as two halves if a job slot is free
const MIN_SPLIT = 50;
// ...up to this many cases at a time, so that a borrowed slot is soon given back
const MAX_SPLIT = 500;

// How many failures of the fast path are double-checked in a clean process.
// If the checks agree, the rest are taken as they are.
const MAX_CHECKS = 3;

// Batches in a row that may stop at their first case before we give up on them
const MAX_STALLS = 3;

/** Same rule as single submissions, except that an empty expected output counts. */
export function gradeTest(result, test) {
  if (result.status.id !== ACCEPTED || test.expected_output == null) return result;
  const matches = (result.stdout || '').trim() === test.expected_output.trim();
  return matches ? result : { ...result, status: getStatusById(WRONG_ANSWER) };
}

/**
 * Run a program against many test cases.
 *
 * `runOne(test)` runs a case in a clean process. `runBatch(tests, seconds)`, if
 * available, runs many cases quickly and returns the results of the leading
 * ones it finished. Unless `isolated` (every case had its own process), its
 * failures are confirmed with `runOne`, so sharing a process between cases can
 * never turn a right answer into a wrong verdict.
 *
 * `borrowSlot()`, if given, returns a function that gives the slot back, or
 * null when none is free. With a slot, a batch runs as two halves at once.
 *
 * Returns { results, timedOut }; results stop early at the first failure (when
 * stopOnFailure), at a compile error, at the total output limit, or when
 * `seconds` have passed.
 */
export async function runTestCases(tests, { runOne, runBatch = null, borrowSlot = null, isolated = false, stopOnFailure = true, seconds }) {
  const deadline = Date.now() + seconds * 1000;
  const results = [];
  let batch = runBatch;
  let split = borrowSlot;
  let batches = 0;
  let checks = 0;
  let stalls = 0;
  let output = 0;

  // Records a result; true if the run is over
  const add = (result) => {
    output += (result.stdout?.length || 0) + (result.stderr?.length || 0);
    if (output > MAX_TOTAL_OUTPUT_KB * 1024) {
      results.push({
        ...result,
        status: OUTPUT_LIMIT_EXCEEDED,
        stdout: null,
        stderr: null,
        message: `Output of all test cases together exceeds ${MAX_TOTAL_OUTPUT_KB / 1024} MB`,
      });
      return true;
    }
    results.push(result);
    return result.status.id === COMPILATION_ERROR
      || (stopOnFailure && result.status.id !== ACCEPTED);
  };

  while (results.length < tests.length) {
    const left = (deadline - Date.now()) / 1000;
    if (left <= 0) return { results, timedOut: true };

    if (batch) {
      const size = BATCH_SIZES[batches++] ?? tests.length;
      let group = tests.slice(results.length, results.length + size);
      const returnSlot = group.length >= MIN_SPLIT ? split?.() : null;
      let finished;
      if (returnSlot) {
        group = group.slice(0, MAX_SPLIT);
        finished = await runHalves(batch, group, left, returnSlot);
        // Something in there ends batches early, which wastes the second half
        if (finished.length < group.length) split = null;
      } else {
        finished = await batch(group, left);
      }
      stalls = finished.length ? 0 : stalls + 1;
      if (stalls >= MAX_STALLS) batch = null;

      let consistent = true;
      for (let i = 0; i < finished.length && consistent; i++) {
        let result = gradeTest(finished[i], group[i]);
        if (result.status.id !== ACCEPTED && !isolated && checks < MAX_CHECKS) {
          checks++;
          const checked = gradeTest(await runOne(group[i]), group[i]);
          consistent = checked.status.id === result.status.id;
          result = checked;
        }
        if (add(result)) return { results, timedOut: false };
      }
      if (!consistent) batch = null;
      if (!consistent || finished.length === group.length) continue;
      if (Date.now() >= deadline) return { results, timedOut: true };
      // The batch could not finish the next case: find out why below
    }

    const test = tests[results.length];
    if (add(gradeTest(await runOne(test), test))) return { results, timedOut: false };
  }
  return { results, timedOut: false };
}

/**
 * Run a batch as two halves at once. Returns the leading finished results, so
 * the second half only counts if the first one is complete.
 */
async function runHalves(batch, group, seconds, returnSlot) {
  const middle = Math.ceil(group.length / 2);
  const second = (async () => batch(group.slice(middle), seconds))().finally(returnSlot);
  // allSettled: both sandboxes must be done with before an error ends the job
  const halves = await Promise.allSettled([batch(group.slice(0, middle), seconds), second]);
  for (const half of halves) if (half.status === 'rejected') throw half.reason;
  const [first, rest] = halves.map((half) => half.value);
  return first.length === middle ? [...first, ...rest] : first;
}

/**
 * One submission result out of the results of its test cases: the first
 * failure if there is one, with the highest time and memory of any case.
 */
export function summarizeTestCases(tests, { results, timedOut }, seconds) {
  const failure = results.find((result) => result.status.id !== ACCEPTED);
  const max = (field) => results.reduce(
    (best, result) => (result[field] != null && (best == null || Number(result[field]) > Number(best)) ? result[field] : best),
    null,
  );
  const summary = {
    status: failure?.status ?? getStatusById(ACCEPTED),
    stdout: failure?.stdout ?? null,
    stderr: failure?.stderr ?? null,
    compile_output: failure?.compile_output ?? null,
    message: failure?.message ?? null,
    exit_code: failure ? failure.exit_code : 0,
    exit_signal: failure?.exit_signal ?? null,
    time: max('time'),
    wall_time: max('wall_time'),
    memory: max('memory'),
    tests_total: tests.length,
    tests_passed: results.filter((result) => result.status.id === ACCEPTED).length,
    test_results: results,
  };
  if (timedOut && !failure) {
    summary.status = getStatusById(TIME_LIMIT_EXCEEDED);
    summary.message = `Time limit for all test cases (${seconds} s) reached after ${results.length} of ${tests.length}`;
  }
  // Same for every case, so only reported once
  if (summary.status.id === COMPILATION_ERROR) {
    summary.test_results = [];
    summary.exit_code = failure.exit_code;
  }
  return summary;
}
