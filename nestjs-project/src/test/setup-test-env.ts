import {
  TEST_ENVIRONMENT,
  WORKER_ENVIRONMENT_DEFAULTS,
  WORKER_ENVIRONMENT_KEYS,
} from './test-environment';

/**
 * Jest `setupFiles` of both configs (unit/integration and e2e). Runs after
 * `dotenv/config`, so these values win over `.env`: no suite touches the
 * development database, bucket or queue prefix unless it opts in explicitly.
 *
 * Before moving to the test resources, the values the environment had (the
 * ones the `video-worker` container reads) are kept in `WORKER_DB_NAME`,
 * `WORKER_STORAGE_BUCKET` and `WORKER_QUEUE_PREFIX`, with the application
 * defaults when absent. The full upload flow
 * (`test/videos-upload-flow.e2e-spec.ts`) points the API back at them; it
 * never reads `.env` itself. `??=` keeps a value already set, so a run can
 * point that suite elsewhere and a second evaluation of this file never
 * records the test resources as the worker's.
 *
 * `DB_NAME` is read by the application (`database.config.ts`, used by the e2e
 * `AppModule`); `DB_DATABASE` by `createTestDataSource`.
 */
const env = process.env;

env[WORKER_ENVIRONMENT_KEYS.DB_NAME] ??=
  env.DB_NAME || WORKER_ENVIRONMENT_DEFAULTS.DB_NAME;
env[WORKER_ENVIRONMENT_KEYS.STORAGE_BUCKET] ??=
  env.STORAGE_BUCKET ?? WORKER_ENVIRONMENT_DEFAULTS.STORAGE_BUCKET;
env[WORKER_ENVIRONMENT_KEYS.QUEUE_PREFIX] ??=
  env.QUEUE_PREFIX ?? WORKER_ENVIRONMENT_DEFAULTS.QUEUE_PREFIX;

env.DB_NAME = TEST_ENVIRONMENT.DB_NAME;
env.DB_DATABASE = TEST_ENVIRONMENT.DB_NAME;
env.STORAGE_BUCKET = TEST_ENVIRONMENT.STORAGE_BUCKET;
env.QUEUE_PREFIX = TEST_ENVIRONMENT.QUEUE_PREFIX;
