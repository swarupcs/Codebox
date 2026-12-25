// Redis pub/sub channel on which workers announce finished submissions.
// The message is the submission token.
export const FINISHED_CHANNEL = 'submissions:finished';
