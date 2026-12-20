import {
  DataSource,
  type DataSourceOptions,
  type MigrationInterface,
} from 'typeorm';
import { TEST_ENVIRONMENT } from './test-environment';

type EntityList = NonNullable<DataSourceOptions['entities']>;

interface TestDataSourceOptions {
  synchronize?: boolean;
  migrations?: (new () => MigrationInterface)[];
  /** Defaults to `DB_DATABASE`, which `setup-test-env.ts` points at the test DB. */
  database?: string;
}

export function createTestDataSource(
  entities: EntityList,
  options: TestDataSourceOptions = {},
): DataSource {
  const {
    synchronize = true,
    migrations,
    database = process.env.DB_DATABASE ?? TEST_ENVIRONMENT.DB_NAME,
  } = options;
  return new DataSource({
    type: 'postgres',
    host: process.env.DB_HOST ?? 'db',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USERNAME ?? 'streamtube',
    password: process.env.DB_PASSWORD ?? 'streamtube',
    database,
    entities,
    synchronize,
    ...(migrations !== undefined && { migrations, migrationsRun: false }),
  });
}

/**
 * Guard for destructive test helpers: they only run against the dedicated
 * test database, never against the development one (or any other).
 */
export function assertTestDatabase(dataSource: DataSource): void {
  const { database } = dataSource.options;
  if (database !== TEST_ENVIRONMENT.DB_NAME) {
    throw new Error(
      `refusing to wipe database "${String(database)}": tests only clean "${TEST_ENVIRONMENT.DB_NAME}"`,
    );
  }
}

export async function cleanAllTables(dataSource: DataSource): Promise<void> {
  assertTestDatabase(dataSource);
  await dataSource.query('DELETE FROM "refresh_tokens"');
  await dataSource.query('DELETE FROM "verification_tokens"');
  await dataSource.query('DELETE FROM "videos"');
  await dataSource.query('DELETE FROM "channels"');
  await dataSource.query('DELETE FROM "users"');
}
