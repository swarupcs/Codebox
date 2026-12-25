// Redis pub/sub channel on which workers announce finished submissions.
// The message is the submission token.
export const FINISHED_CHANNEL = 'submissions:finished';

// Test cases of a submission. Kept out of the job and the submission record,
// which BullMQ and the result cache hold on to long after the run.
export const testsKey = (token) => `submission-tests:${token}`;
