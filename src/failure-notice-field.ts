/**
 * Content flag on a failure notice. Copy of the runner's FAILURE_NOTICE_FIELD
 * (container/agent-runner/src/formatter.ts); channels/cli.test.ts pins it to
 * that and to scripts/chat.ts so a rename fails a test.
 */
export const FAILURE_NOTICE_FIELD = 'failureNotice';
