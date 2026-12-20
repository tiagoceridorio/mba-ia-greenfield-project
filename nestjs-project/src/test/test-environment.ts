import { DEFAULT_DB_NAME } from '../config/database.config';
import { DEFAULT_QUEUE_PREFIX } from '../config/queue.config';
import { DEFAULT_STORAGE_BUCKET } from '../config/storage.config';

/**
 * Resources owned by the test suites, never by the development environment.
 * The database lives in the same Postgres of the Compose (`db`), created by
 * the Jest `globalSetup` (`global-setup.ts`); bucket and queue prefix are the
 * defaults for suites that do not pick their own.
 *
 * The only suite on the development resources is the full upload flow
 * (`test/videos-upload-flow.e2e-spec.ts`), because the `video-worker`
 * container reads them; it removes only what it creates.
 */
export const TEST_ENVIRONMENT = {
  DB_NAME: 'streamtube_test',
  STORAGE_BUCKET: 'streamtube-videos-test',
  QUEUE_PREFIX: 'streamtube-test',
} as const;

/**
 * Fallbacks of `WORKER_DB_NAME`, `WORKER_STORAGE_BUCKET` and
 * `WORKER_QUEUE_PREFIX` (`setup-test-env.ts`) when the environment has no
 * value: the application defaults, which the `video-worker` container uses
 * in that case too.
 */
export const WORKER_ENVIRONMENT_DEFAULTS = {
  DB_NAME: DEFAULT_DB_NAME,
  STORAGE_BUCKET: DEFAULT_STORAGE_BUCKET,
  QUEUE_PREFIX: DEFAULT_QUEUE_PREFIX,
} as const;

/** Variables `setup-test-env.ts` fills with the worker's resources. */
export const WORKER_ENVIRONMENT_KEYS = {
  DB_NAME: 'WORKER_DB_NAME',
  STORAGE_BUCKET: 'WORKER_STORAGE_BUCKET',
  QUEUE_PREFIX: 'WORKER_QUEUE_PREFIX',
} as const;
