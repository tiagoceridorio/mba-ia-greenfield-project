import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Video } from '../videos/entities/video.entity';
import { CreateUsersAndChannels1775687773260 } from './migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from './migrations/1777579850478-CreateAuthTokens';
import { CreateVideos1797797175786 } from './migrations/1797797175786-CreateVideos';
import { AddVideoProcessingToken1797802495294 } from './migrations/1797802495294-AddVideoProcessingToken';
import {
  assertTestDatabase,
  createTestDataSource,
} from '../test/create-test-data-source';

const MANAGED_TABLES = [
  'users',
  'channels',
  'refresh_tokens',
  'verification_tokens',
  'videos',
];

describe('Database migrations (integration)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [User, Channel, RefreshToken, VerificationToken, Video],
      {
        synchronize: false,
        migrations: [
          CreateUsersAndChannels1775687773260,
          CreateAuthTokens1777579850478,
          CreateVideos1797797175786,
          AddVideoProcessingToken1797802495294,
        ],
      },
    );

    // This suite drops every table: only ever on the dedicated test database.
    assertTestDatabase(dataSource);
    await dataSource.initialize();

    // Drops run one at a time: a single pg client does not run queries in
    // parallel, and Promise.all here only hides ordering and error sources.
    for (const table of [...MANAGED_TABLES, 'migrations']) {
      await dataSource.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
    }

    // Enum types outlive their tables; without this, re-applying the
    // migrations fails with `type "..._enum" already exists`.
    const enumTypes = await dataSource.query<{ typname: string }[]>(
      `SELECT t.typname FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'public' AND t.typtype = 'e'`,
    );
    for (const { typname } of enumTypes) {
      await dataSource.query(`DROP TYPE IF EXISTS "${typname}" CASCADE`);
    }
  });

  afterAll(async () => {
    // The last tests undo the video migrations, leaving `videos` missing.
    // Re-apply so the test DB is fully migrated when subsequent suites run.
    await dataSource.runMigrations();
    await dataSource.destroy();
  });

  it('should apply all migrations and create all five tables', async () => {
    const ranMigrations = await dataSource.runMigrations();

    expect(ranMigrations).toHaveLength(4);

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [MANAGED_TABLES],
    );
    const tableNames = result.map((r) => r.table_name);
    expect(tableNames).toEqual([
      'channels',
      'refresh_tokens',
      'users',
      'verification_tokens',
      'videos',
    ]);
  });

  it('should add videos.processing_token as a nullable uuid', async () => {
    const columns = await dataSource.query<
      { data_type: string; is_nullable: string }[]
    >(
      `SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'videos'
         AND column_name = 'processing_token'`,
    );

    expect(columns).toEqual([{ data_type: 'uuid', is_nullable: 'YES' }]);
  });

  it('should revert AddVideoProcessingToken by dropping only the column', async () => {
    await dataSource.undoLastMigration();

    const columns = await dataSource.query<{ column_name: string }[]>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'videos'
         AND column_name = 'processing_token'`,
    );
    expect(columns).toHaveLength(0);
    const videosTable = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'videos'`,
    );
    expect(videosTable).toHaveLength(1);
  });

  it('should then revert CreateVideos and remove the videos table and its enum type', async () => {
    await dataSource.undoLastMigration();

    const videosTable = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'videos'`,
    );
    expect(videosTable).toHaveLength(0);

    const statusEnum = await dataSource.query<{ typname: string }[]>(
      `SELECT typname FROM pg_type WHERE typname = 'videos_status_enum'`,
    );
    expect(statusEnum).toHaveLength(0);

    const earlierTables = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [['refresh_tokens', 'verification_tokens']],
    );
    expect(earlierTables).toHaveLength(2);
  });
});
