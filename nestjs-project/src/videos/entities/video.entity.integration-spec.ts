import { randomUUID } from 'node:crypto';
import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { VIDEO_MAX_SIZE_BYTES } from '../videos.constants';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

const PG_UNIQUE_VIOLATION = '23505';
const PG_CHECK_VIOLATION = '23514';
const PG_INVALID_TEXT_REPRESENTATION = '22P02';

interface PgDriverError extends Error {
  code?: string;
}

async function expectPgError(
  operation: Promise<unknown>,
  code: string,
): Promise<void> {
  const error: unknown = await operation.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(QueryFailedError);
  expect((error as QueryFailedError<PgDriverError>).driverError.code).toBe(
    code,
  );
}

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;

  async function createChannel(): Promise<Channel> {
    const n = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `video_owner_${n}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Canal ${n}`,
        nickname: `videoowner${n}`,
        user_id: user.id,
      }),
    );
  }

  function buildVideo(channel: Channel, overrides: Partial<Video> = {}): Video {
    const id = randomUUID();
    return videoRepository.create({
      id,
      channel_id: channel.id,
      slug: `s${String(++counter).padStart(10, '0')}`,
      original_filename: 'ferias-na-praia.mp4',
      declared_size_bytes: 157286400,
      upload_id: 'upload-id-from-storage',
      original_key: `videos/${id}/original`,
      ...overrides,
    });
  }

  it('should default status to rascunho when not provided', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(buildVideo(channel));

    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.status).toBe(VideoStatus.RASCUNHO);
  });

  it('should reject a status outside the videos_status_enum values', async () => {
    const channel = await createChannel();
    const video = buildVideo(channel);

    await expectPgError(
      dataSource.query(
        `INSERT INTO "videos" ("channel_id", "slug", "status", "original_filename", "declared_size_bytes", "original_key")
         VALUES ($1, $2, 'publicado', $3, $4, $5)`,
        [
          channel.id,
          video.slug,
          video.original_filename,
          video.declared_size_bytes,
          video.original_key,
        ],
      ),
      PG_INVALID_TEXT_REPRESENTATION,
    );
  });

  it('should reject a second video with the same slug (23505)', async () => {
    const channel = await createChannel();
    await videoRepository.save(buildVideo(channel, { slug: 'dQw4w9WgXcQ' }));

    await expectPgError(
      videoRepository.save(buildVideo(channel, { slug: 'dQw4w9WgXcQ' })),
      PG_UNIQUE_VIOLATION,
    );
  });

  it('should reject declared_size_bytes above 10GB (CHECK violation)', async () => {
    const channel = await createChannel();

    await expectPgError(
      videoRepository.save(
        buildVideo(channel, { declared_size_bytes: VIDEO_MAX_SIZE_BYTES + 1 }),
      ),
      PG_CHECK_VIOLATION,
    );
  });

  it('should reject declared_size_bytes of zero (CHECK violation)', async () => {
    const channel = await createChannel();

    await expectPgError(
      videoRepository.save(buildVideo(channel, { declared_size_bytes: 0 })),
      PG_CHECK_VIOLATION,
    );
  });

  it('should accept exactly 10GB and read bigint columns back as numbers', async () => {
    const channel = await createChannel();
    const saved = await videoRepository.save(
      buildVideo(channel, {
        declared_size_bytes: VIDEO_MAX_SIZE_BYTES,
        size_bytes: VIDEO_MAX_SIZE_BYTES,
      }),
    );

    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.declared_size_bytes).toBe(10737418240);
    expect(found.size_bytes).toBe(10737418240);
  });

  it('should read a null size_bytes back as null', async () => {
    const channel = await createChannel();
    const saved = await videoRepository.save(buildVideo(channel));

    const found = await videoRepository.findOneByOrFail({ id: saved.id });

    expect(found.size_bytes).toBeNull();
  });

  it('should delete the videos of a channel when the channel is deleted', async () => {
    const channel = await createChannel();
    const otherChannel = await createChannel();
    await videoRepository.save(buildVideo(channel));
    await videoRepository.save(buildVideo(channel));
    const kept = await videoRepository.save(buildVideo(otherChannel));

    await channelRepository.delete({ id: channel.id });

    expect(await videoRepository.countBy({ channel_id: channel.id })).toBe(0);
    expect(await videoRepository.findOneBy({ id: kept.id })).not.toBeNull();
  });

  it('should reject a video whose channel does not exist (FK)', async () => {
    const channel = await createChannel();
    const orphan = buildVideo(channel, { channel_id: randomUUID() });

    await expect(videoRepository.save(orphan)).rejects.toThrow(
      QueryFailedError,
    );
  });
});
