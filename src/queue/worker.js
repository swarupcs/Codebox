import { Worker } from 'bullmq';
import Redis from 'ioredis';
import config from '../utils/config.js';
import logger from '../utils/logger.js';
import { executeCode, compareOutput } from './jobs/executeCode.js';
import { getStatusById } from '../languages/index.js';
import { FINISHED_CHANNEL, testsKey } from './channels.js';

// Redis runs with noeviction, so results with a lot of output (up to
// max_file_size) must not pile up for the full TTL and fill it.
const LARGE_RESULT_LENGTH = 256 * 1024;
const LARGE_RESULT_TTL = 300;

let redis = null;
let worker = null;

/**
 * Update submission result in Redis
 */
async function updateSubmissionResult(token, result) {
  const json = JSON.stringify(result);
  const ttl = json.length > LARGE_RESULT_LENGTH
    ? Math.min(config.cache.resultTtl, LARGE_RESULT_TTL)
    : config.cache.resultTtl;
  await redis.setex(`submission:${token}`, ttl, json);
}

/**
 * Store the final result, then wake any API request waiting for it
 */
async function finishSubmission(token, result) {
  await updateSubmissionResult(token, result);
  try {
    await redis.publish(FINISHED_CHANNEL, token);
  } catch (error) {
    // Waiters re-check on their own; a lost wake-up must not re-run the job
    logger.warn({ event: 'finish_publish_failed', token, error: error.message });
  }
}

/**
 * Send callback to URL if configured
 */
async function sendCallback(callbackUrl, submission) {
  if (!callbackUrl) return;

  try {
    const response = await fetch(callbackUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(submission),
    });

    logger.info({
      event: 'callback_sent',
      token: submission.token,
      url: callbackUrl,
      status: response.status,
    });
  } catch (error) {
    logger.error({
      event: 'callback_failed',
      token: submission.token,
      url: callbackUrl,
      error: error.message,
    });
  }
}

/**
 * Process a submission job
 */
async function processJob(job) {
  const submission = job.data;
  const token = submission.token;

  logger.info({
    event: 'job_started',
    token,
    jobId: job.id,
  });

  // Update status to Processing
  await updateSubmissionResult(token, {
    ...submission,
    status: getStatusById(2), // Processing
  });

  // Execute the code
  let result;
  if (submission.tests_total) {
    const tests = await redis.get(testsKey(token));
    if (!tests) throw new Error('Test cases expired before the submission ran');
    result = await executeCode(submission, JSON.parse(tests));
  } else {
    result = await executeCode(submission);
  }

  // Check expected output if provided
  if (!submission.tests_total && submission.expected_output && result.status.id === 3) {
    const matches = compareOutput(result.stdout, submission.expected_output);
    if (matches === false) {
      result.status = getStatusById(4); // Wrong Answer
    }
  }

  // Store final result
  await finishSubmission(token, result);
  if (submission.tests_total) await redis.del(testsKey(token));

  // Send callback if configured
  if (submission.callback_url) {
    await sendCallback(submission.callback_url, result);
  }

  logger.info({
    event: 'job_completed',
    token,
    jobId: job.id,
    status: result.status.id,
  });

  // Not the result itself: BullMQ would keep a second copy of it in Redis
  return { status: result.status.id };
}

/**
 * Start the worker
 */
export async function startWorker() {
  redis = new Redis(config.redis.url, {
    maxRetriesPerRequest: null,
  });

  redis.on('error', (err) => {
    logger.error({ err }, 'Worker Redis connection error');
  });

  redis.on('connect', () => {
    logger.info('Worker connected to Redis');
  });

  worker = new Worker('submissions', processJob, {
    connection: redis,
    concurrency: config.worker.concurrency,
    removeOnComplete: { count: 100 },
    removeOnFail: { count: 1000 },
  });

  worker.on('completed', (job, result) => {
    logger.debug({
      event: 'worker_job_completed',
      jobId: job.id,
      token: job.data.token,
    });
  });

  worker.on('failed', (job, err) => {
    logger.error({
      event: 'worker_job_failed',
      jobId: job?.id,
      token: job?.data?.token,
      error: err.message,
    });
  });

  worker.on('error', (err) => {
    logger.error({ err }, 'Worker error');
  });

  logger.info({
    event: 'worker_started',
    concurrency: config.worker.concurrency,
  });

  return worker;
}

/**
 * Stop the worker gracefully
 */
export async function stopWorker() {
  if (worker) {
    await worker.close();
    logger.info('Worker stopped');
  }
  if (redis) {
    await redis.quit();
  }
}

// Run as main script
if (process.argv[1].endsWith('worker.js')) {
  startWorker().catch((err) => {
    logger.error({ err }, 'Failed to start worker');
    process.exit(1);
  });

  // Graceful shutdown
  process.on('SIGTERM', async () => {
    logger.info('Received SIGTERM, shutting down...');
    await stopWorker();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    logger.info('Received SIGINT, shutting down...');
    await stopWorker();
    process.exit(0);
  });
}

export default {
  startWorker,
  stopWorker,
};
