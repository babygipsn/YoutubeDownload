export const MSG = {
  GET_MODEL: 'get-model',
  FETCH_PLAYER: 'fetch-player',
  START_JOB: 'start-job',
  CANCEL_JOB: 'cancel-job',
  JOB_PROGRESS: 'job-progress',
  JOB_DONE: 'job-done',
  JOB_ERROR: 'job-error',
  RUN_JOB: 'run-job',
  ABORT_JOB: 'abort-job',
  DELIVER: 'deliver',
  REVOKE: 'revoke',
  REFRESH_URL: 'refresh-url'
};

export const TARGET = {
  BACKGROUND: 'background',
  OFFSCREEN: 'offscreen'
};

export const PHASE = {
  PREPARING: 'preparing',
  VIDEO: 'video',
  AUDIO: 'audio',
  MUXING: 'muxing',
  ENCODING: 'encoding',
  SAVING: 'saving'
};

export const ERR = {
  NO_DATA: 'errNoData',
  NOT_WATCH: 'errNotWatch',
  LIVE: 'errLive',
  DRM: 'errDrm',
  UNAVAILABLE: 'errUnavailable',
  NO_STREAMS: 'errNoStreams',
  NETWORK: 'errNetwork',
  MEMORY: 'errMemory'
};

export class JobError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'JobError';
    this.code = code;
    this.detail = detail ?? '';
  }
}
