import { TEST_ENVIRONMENT } from './test-environment';

/**
 * Jest `setupFiles` of both configs (unit/integration and e2e). Runs after
 * `dotenv/config`, so these values win over `.env`: no suite touches the
 * development database, bucket or queue prefix unless it opts in explicitly.
 *
 * `DB_NAME` is read by the application (`database.config.ts`, used by the e2e
 * `AppModule`); `DB_DATABASE` by `createTestDataSource`.
 */
process.env.DB_NAME = TEST_ENVIRONMENT.DB_NAME;
process.env.DB_DATABASE = TEST_ENVIRONMENT.DB_NAME;
process.env.STORAGE_BUCKET = TEST_ENVIRONMENT.STORAGE_BUCKET;
process.env.QUEUE_PREFIX = TEST_ENVIRONMENT.QUEUE_PREFIX;
