// Message + port names shared across contexts.
export const MSG = {
  // popup/manager -> worker
  GET_CONTEXT: 'plm:get-context',
  START_JOB: 'plm:start-job',
  CANCEL_JOB: 'plm:cancel-job',
  GET_JOB: 'plm:get-job',
  GET_STATE: 'plm:get-state',
  CLEAR_JOB: 'plm:clear-job',
  RETRY_FAILED: 'plm:retry-failed',
  RESUME_JOB: 'plm:resume-job',
  EXPORT_ZIP_DONE: 'plm:zip-done',

  // worker -> content
  CRAWL: 'plm:crawl',
  PROBE: 'plm:probe',
  CANCEL_CRAWL: 'plm:cancel-crawl',

  // content -> worker (via port)
  CRAWL_PROGRESS: 'plm:crawl-progress',
  CRAWL_PINS: 'plm:crawl-pins',
  CRAWL_DONE: 'plm:crawl-done',
  CRAWL_ERROR: 'plm:crawl-error',

  // worker -> UI broadcast
  JOB_UPDATE: 'plm:job-update',
};

export const PORT = {
  CRAWL: 'plm-crawl',
  KEEPALIVE: 'plm-keepalive',
};
