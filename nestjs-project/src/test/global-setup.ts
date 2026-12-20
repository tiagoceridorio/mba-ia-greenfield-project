import 'dotenv/config';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import { Video } from '../videos/entities/video.entity';
import { CreateUsersAndChannels1775687773260 } from '../database/migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from '../database/migrations/1777579850478-CreateAuthTokens';
import { CreateVideos1797797175786 } from '../database/migrations/1797797175786-CreateVideos';
import { AddVideoProcessingToken1797802495294 } from '../database/migrations/1797802495294-AddVideoProcessingToken';
import { createTestDataSource } from './create-test-data-source';
import { TEST_ENVIRONMENT } from './test-environment';

/** Maintenance database every Postgres has; used only to create the test one. */
const MAINTENANCE_DATABASE = 'postgres';
const PG_DUPLICATE_DATABASE = '42P04';

const ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

const MIGRATIONS = [
  CreateUsersAndChannels1775687773260,
  CreateAuthTokens1777579850478,
  CreateVideos1797797175786,
  AddVideoProcessingToken1797802495294,
];

/** `CREATE DATABASE` has no `IF NOT EXISTS`: check first, tolerate a race. */
async function createTestDatabaseIfMissing(): Promise<void> {
  const maintenance = createTestDataSource([], {
    synchronize: false,
    database: MAINTENANCE_DATABASE,
  });
  await maintenance.initialize();
  try {
    const existing = await maintenance.query<unknown[]>(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [TEST_ENVIRONMENT.DB_NAME],
    );
    if (existing.length > 0) {
      return;
    }
    try {
      await maintenance.query(`CREATE DATABASE "${TEST_ENVIRONMENT.DB_NAME}"`);
    } catch (error) {
      // Created by a concurrent run between the check and the CREATE.
      if ((error as { code?: string }).code !== PG_DUPLICATE_DATABASE) {
        throw error;
      }
    }
  } finally {
    await maintenance.destroy();
  }
}

/**
 * The entities are passed, as in `src/database/data-source.ts`, because the
 * migrations use `uuid_generate_v4()` and the TypeORM postgres driver only
 * installs the `uuid-ossp` extension on connect when an entity needs it.
 */
async function migrateTestDatabase(): Promise<void> {
  const testDb = createTestDataSource(ENTITIES, {
    synchronize: false,
    database: TEST_ENVIRONMENT.DB_NAME,
    migrations: MIGRATIONS,
  });
  await testDb.initialize();
  try {
    await testDb.runMigrations();
  } finally {
    await testDb.destroy();
  }
}

/**
 * Jest `globalSetup` of both configs: makes sure the dedicated test database
 * exists in the Compose Postgres and is fully migrated before any suite runs.
 */
export default async function globalSetup(): Promise<void> {
  await createTestDatabaseIfMissing();
  await migrateTestDatabase();
}
