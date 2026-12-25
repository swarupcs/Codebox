import { getStatusById } from '../../languages/index.js';
import { getExecutor, getExecutorType } from '../../executor/ExecutorFactory.js';
import { analyzeCode } from '../../security/codeAnalyzer.js';
import { runTestCases, summarizeTestCases } from '../../executor/testCases.js';
import config from '../../utils/config.js';
import logger from '../../utils/logger.js';

/**
 * Execute code submission job
 * @param {object} submission - The submission data
 * @param {Array|null} tests - Test cases to run instead of submission.stdin
 * @returns {object} Execution result
 */
export async function executeCode(submission, tests = null) {
  const executor = getExecutor();
  const executorType = getExecutorType();

  // Pre-execution security scan
  const scan = analyzeCode(submission.source_code, submission.language_id);
  if (scan.rejected) {
    logger.warn({
      event: 'code_rejected',
      token: submission.token,
      language_id: submission.language_id,
      reason: scan.reason,
    });

    return {
      ...submission,
      status: getStatusById(6),
      compile_output: `Rejected: ${scan.reason}`,
      stdout: null,
      stderr: null,
      time: null,
      wall_time: null,
      memory: null,
      exit_code: null,
      exit_signal: null,
      finished_at: new Date().toISOString(),
    };
  }

  logger.info({
    event: 'execution_started',
    token: submission.token,
    language_id: submission.language_id,
    executor: executorType,
  });

  const startTime = Date.now();

  try {
    const result = tests
      ? await executeTests(executor, submission, tests)
      : await executor.execute(submission);

    const executionTime = Date.now() - startTime;

    logger.info({
      event: 'execution_completed',
      token: submission.token,
      status: result.status.id,
      time: result.time,
      memory: result.memory,
      executionTime,
      executor: executorType,
    });

    return {
      ...submission,
      ...result,
      finished_at: new Date().toISOString(),
    };
  } catch (error) {
    logger.error({
      event: 'execution_failed',
      token: submission.token,
      error: error.message,
      executor: executorType,
    });

    return {
      ...submission,
      status: getStatusById(13), // Internal Error
      message: error.message,
      finished_at: new Date().toISOString(),
    };
  }
}

/**
 * Run many test cases; executors without support for it run them one by one
 */
async function executeTests(executor, submission, tests) {
  if (executor.executeTests) return executor.executeTests(submission, tests);
  const seconds = config.execution.testCasesTimeLimit;
  const outcome = await runTestCases(tests, {
    runOne: ({ stdin }) => executor.execute({ ...submission, stdin }),
    stopOnFailure: submission.stop_on_first_failure !== false,
    seconds,
  });
  return summarizeTestCases(tests, outcome, seconds);
}

/**
 * Compare output with expected output
 */
export function compareOutput(actual, expected) {
  if (!expected) return null;

  // Normalize outputs (trim trailing whitespace/newlines)
  const normalizedActual = (actual || '').trim();
  const normalizedExpected = expected.trim();

  return normalizedActual === normalizedExpected;
}

export default executeCode;
