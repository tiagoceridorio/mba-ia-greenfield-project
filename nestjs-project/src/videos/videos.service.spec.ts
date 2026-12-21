import { Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import type { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import {
  StorageTimeoutException,
  MediaNotFoundException,
  UploadNotFoundException,
} from '../storage/storage.exceptions';
import { StorageService, type StoredPart } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoProcessingQueue } from './queue/video-processing.queue';
import {
  SLUG_MAX_ATTEMPTS,
  STORAGE_REQUEST_TIMEOUT_MS,
  VIDEO_ENQUEUE_TIMEOUT_MS,
} from './videos.constants';
import {
  ChannelNotFoundException,
  InvalidPartNumberException,
  InvalidVideoStateException,
  UploadIncompleteException,
  UploadInProgressException,
  UploadSizeMismatchException,
  VideoNotFoundException,
} from './videos.exceptions';
import { VideosService } from './videos.service';

const PART_SIZE = 67108864;
const USER_ID = 'user-1';
const CHANNEL: Channel = { id: 'channel-1', user_id: USER_ID } as Channel;
const VIDEO_CONFIG = {
  partSizeBytes: PART_SIZE,
} as ConfigType<typeof videoConfig>;
const STORAGE_CONFIG = {
  publicUrlTtlSeconds: 900,
} as ConfigType<typeof storageConfig>;

function makeUniqueError(column: string): QueryFailedError {
  const driverError = Object.assign(new Error('duplicate key'), {
    code: '23505',
    detail: `Key (${column})=(abc) already exists.`,
  });
  return new QueryFailedError('INSERT', [], driverError);
}

function makeDriverError(code: string): QueryFailedError {
  const driverError = Object.assign(new Error(`pg error ${code}`), { code });
  return new QueryFailedError('SELECT', [], driverError);
}

function makeVideo(overrides: Partial<Video> = {}): Video {
  return Object.assign(new Video(), {
    id: 'video-1',
    channel_id: CHANNEL.id,
    slug: 'AbCdEfGhIjK',
    status: VideoStatus.RASCUNHO,
    original_filename: 'clip.mp4',
    declared_size_bytes: 100000000,
    upload_id: 'upload-1',
    original_key: 'videos/video-1/original',
    size_bytes: null,
    processing_started_at: null,
    ...overrides,
  });
}

function makeMocks() {
  const videoRepository = {
    insert: jest.fn<Promise<unknown>, [Partial<Video>]>(),
    findOneBy: jest.fn<Promise<Video | null>, [Partial<Video>]>(),
    update: jest.fn<Promise<unknown>, [string, Partial<Video>]>(),
    delete: jest.fn<Promise<unknown>, [string]>(),
  };
  /** Transactional EntityManager used by `completeUpload` and `abortUpload`. */
  const manager = {
    query: jest.fn<Promise<unknown>, [string]>().mockResolvedValue([]),
    findOne: jest.fn<
      Promise<Video | null>,
      [unknown, { where: Partial<Video>; lock: { mode: string } }]
    >(),
    update: jest.fn<Promise<unknown>, [unknown, string, Partial<Video>]>(),
    delete: jest.fn<Promise<unknown>, [unknown, string]>(),
  };
  const dataSource = {
    transaction: jest.fn(
      (callback: (m: typeof manager) => Promise<unknown>): Promise<unknown> =>
        callback(manager),
    ),
  };
  const channelsService = {
    findByUserId: jest
      .fn<Promise<Channel | null>, [string]>()
      .mockResolvedValue(CHANNEL),
  };
  const storageService = {
    createMultipartUpload: jest
      .fn<Promise<string>, [string, string]>()
      .mockResolvedValue('upload-1'),
    presignUploadPart: jest
      .fn<Promise<string>, [string, string, number, number]>()
      .mockResolvedValue('https://storage/part'),
    assertMultipartUploadExists: jest
      .fn<Promise<void>, [string, string]>()
      .mockResolvedValue(undefined),
    listParts: jest.fn<Promise<StoredPart[]>, [string, string, AbortSignal?]>(),
    completeMultipartUpload: jest.fn<
      Promise<void>,
      [string, string, unknown, AbortSignal?]
    >(),
    headObject: jest.fn<
      Promise<{ contentLength: number; contentType: string | undefined }>,
      [string, AbortSignal?]
    >(),
    deleteObject: jest.fn<Promise<void>, [string, AbortSignal?]>(),
    abortMultipartUpload: jest.fn<
      Promise<void>,
      [string, string, AbortSignal?]
    >(),
  };
  const queue = {
    enqueue: jest.fn<Promise<void>, [string]>().mockResolvedValue(undefined),
  };
  return {
    videoRepository,
    manager,
    dataSource,
    channelsService,
    storageService,
    queue,
  };
}

async function setup() {
  const mocks = makeMocks();
  const module = await Test.createTestingModule({
    providers: [
      VideosService,
      { provide: getRepositoryToken(Video), useValue: mocks.videoRepository },
      { provide: DataSource, useValue: mocks.dataSource },
      { provide: ChannelsService, useValue: mocks.channelsService },
      { provide: StorageService, useValue: mocks.storageService },
      { provide: VideoProcessingQueue, useValue: mocks.queue },
      { provide: videoConfig.KEY, useValue: VIDEO_CONFIG },
      { provide: storageConfig.KEY, useValue: STORAGE_CONFIG },
    ],
  }).compile();
  return { service: module.get(VideosService), ...mocks };
}

/** Parts exactly as signed for a 100000000-byte video (2 parts). */
function fullParts(): StoredPart[] {
  return [
    { partNumber: 1, etag: '"e1"', size: PART_SIZE },
    { partNumber: 2, etag: '"e2"', size: 100000000 - PART_SIZE },
  ];
}

describe('VideosService', () => {
  describe('createDraft', () => {
    const input = {
      filename: 'clip.mp4',
      size_bytes: 10737418240,
      mime_type: 'video/mp4',
    };

    it('should open the multipart upload and insert the draft with 160 parts for 10GB', async () => {
      const { service, videoRepository, storageService } = await setup();
      videoRepository.insert.mockResolvedValue({});

      const result = await service.createDraft(USER_ID, input);

      expect(result.status).toBe(VideoStatus.RASCUNHO);
      expect(result.part_size).toBe(PART_SIZE);
      expect(result.part_count).toBe(160);
      expect(result.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(storageService.createMultipartUpload).toHaveBeenCalledWith(
        `videos/${result.id}/original`,
        'video/mp4',
      );
      expect(videoRepository.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          id: result.id,
          channel_id: CHANNEL.id,
          slug: result.slug,
          declared_size_bytes: 10737418240,
          upload_id: 'upload-1',
          original_key: `videos/${result.id}/original`,
          original_filename: 'clip.mp4',
        }),
      );
    });

    it('should throw CHANNEL_NOT_FOUND without touching storage when the user has no channel', async () => {
      const { service, channelsService, storageService } = await setup();
      channelsService.findByUserId.mockResolvedValue(null);

      await expect(service.createDraft(USER_ID, input)).rejects.toBeInstanceOf(
        ChannelNotFoundException,
      );
      expect(storageService.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('should draw a new slug when the slug UNIQUE constraint fires', async () => {
      const { service, videoRepository } = await setup();
      videoRepository.insert
        .mockRejectedValueOnce(makeUniqueError('slug'))
        .mockResolvedValueOnce({});

      const result = await service.createDraft(USER_ID, input);

      expect(videoRepository.insert).toHaveBeenCalledTimes(2);
      const firstSlug = videoRepository.insert.mock.calls[0][0].slug;
      const secondSlug = videoRepository.insert.mock.calls[1][0].slug;
      expect(firstSlug).not.toBe(secondSlug);
      expect(result.slug).toBe(secondSlug);
    });

    it('should give up after the max attempts and abort the multipart upload', async () => {
      const { service, videoRepository, storageService } = await setup();
      videoRepository.insert.mockRejectedValue(makeUniqueError('slug'));

      await expect(service.createDraft(USER_ID, input)).rejects.toBeInstanceOf(
        QueryFailedError,
      );
      expect(videoRepository.insert).toHaveBeenCalledTimes(SLUG_MAX_ATTEMPTS);
      expect(storageService.abortMultipartUpload).toHaveBeenCalledWith(
        expect.stringMatching(/^videos\/.+\/original$/),
        'upload-1',
      );
    });

    it('should not retry a unique violation on another column', async () => {
      const { service, videoRepository, storageService } = await setup();
      videoRepository.insert.mockRejectedValue(makeUniqueError('id'));

      await expect(service.createDraft(USER_ID, input)).rejects.toBeInstanceOf(
        QueryFailedError,
      );
      expect(videoRepository.insert).toHaveBeenCalledTimes(1);
      expect(storageService.abortMultipartUpload).toHaveBeenCalledTimes(1);
    });
  });

  describe('signPart', () => {
    it('should sign a full-size part for a part before the last', async () => {
      const { service, videoRepository, storageService } = await setup();
      videoRepository.findOneBy.mockResolvedValue(makeVideo());

      const result = await service.signPart(USER_ID, 'video-1', 1);

      expect(result).toEqual({
        part_number: 1,
        url: 'https://storage/part',
        content_length: PART_SIZE,
        expires_in: 900,
      });
      expect(storageService.presignUploadPart).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
        1,
        PART_SIZE,
      );
    });

    it('should sign the remainder for the last part', async () => {
      const { service, videoRepository } = await setup();
      videoRepository.findOneBy.mockResolvedValue(makeVideo());

      const result = await service.signPart(USER_ID, 'video-1', 2);

      expect(result.content_length).toBe(32891136);
    });

    it('should throw INVALID_PART_NUMBER for part_count + 1', async () => {
      const { service, videoRepository, storageService } = await setup();
      videoRepository.findOneBy.mockResolvedValue(makeVideo());

      await expect(
        service.signPart(USER_ID, 'video-1', 3),
      ).rejects.toBeInstanceOf(InvalidPartNumberException);
      expect(storageService.presignUploadPart).not.toHaveBeenCalled();
    });

    it('should throw INVALID_VIDEO_STATE when the video is no longer a draft', async () => {
      const { service, videoRepository } = await setup();
      videoRepository.findOneBy.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSANDO, upload_id: null }),
      );

      await expect(
        service.signPart(USER_ID, 'video-1', 1),
      ).rejects.toBeInstanceOf(InvalidVideoStateException);
    });

    it('should throw VIDEO_NOT_FOUND for a video of another channel', async () => {
      const { service, videoRepository } = await setup();
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.signPart(USER_ID, 'video-1', 1),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(videoRepository.findOneBy).toHaveBeenCalledWith({
        id: 'video-1',
        channel_id: CHANNEL.id,
      });
    });

    it('should throw UPLOAD_NOT_FOUND without signing when the upload is gone from the storage', async () => {
      const { service, videoRepository, storageService } = await setup();
      videoRepository.findOneBy.mockResolvedValue(makeVideo());
      storageService.assertMultipartUploadExists.mockRejectedValue(
        new UploadNotFoundException(),
      );

      await expect(
        service.signPart(USER_ID, 'video-1', 1),
      ).rejects.toBeInstanceOf(UploadNotFoundException);
      expect(storageService.assertMultipartUploadExists).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
      );
      expect(storageService.presignUploadPart).not.toHaveBeenCalled();
    });
  });

  describe('completeUpload', () => {
    function readyToComplete(
      mocks: Awaited<ReturnType<typeof setup>>,
      storedSize = 100000000,
    ): void {
      mocks.manager.findOne.mockResolvedValue(makeVideo());
      mocks.storageService.listParts.mockResolvedValue(fullParts());
      mocks.storageService.headObject.mockResolvedValue({
        contentLength: storedSize,
        contentType: 'video/mp4',
      });
    }

    it('should lock the owned row, complete, move to processando and enqueue after the commit', async () => {
      const mocks = await setup();
      const { service, manager, dataSource, storageService, queue } = mocks;
      readyToComplete(mocks);

      const result = await service.completeUpload(USER_ID, 'video-1');

      expect(manager.findOne).toHaveBeenCalledWith(Video, {
        where: { id: 'video-1', channel_id: CHANNEL.id },
        lock: { mode: 'pessimistic_write' },
      });
      expect(storageService.completeMultipartUpload).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
        [
          { partNumber: 1, etag: '"e1"' },
          { partNumber: 2, etag: '"e2"' },
        ],
        expect.any(AbortSignal),
      );
      expect(manager.update).toHaveBeenCalledWith(
        Video,
        'video-1',
        expect.objectContaining({
          status: VideoStatus.PROCESSANDO,
          upload_id: null,
          size_bytes: 100000000,
          processing_started_at: expect.any(Date) as Date,
        }),
      );
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(queue.enqueue).toHaveBeenCalledWith('video-1');
      expect(manager.update.mock.invocationCallOrder[0]).toBeLessThan(
        queue.enqueue.mock.invocationCallOrder[0],
      );
      expect(result.status).toBe(VideoStatus.PROCESSANDO);
    });

    it('should throw INVALID_VIDEO_STATE when the locked row is no longer a draft', async () => {
      const { service, manager, storageService, queue } = await setup();
      manager.findOne.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSANDO, upload_id: null }),
      );

      await expect(
        service.completeUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(InvalidVideoStateException);
      expect(storageService.listParts).not.toHaveBeenCalled();
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
    });

    it('should propagate UPLOAD_NOT_FOUND without writing or enqueueing when the upload is gone', async () => {
      const mocks = await setup();
      const { service, manager, storageService, queue } = mocks;
      readyToComplete(mocks);
      storageService.listParts.mockRejectedValue(new UploadNotFoundException());
      storageService.headObject.mockRejectedValue(new MediaNotFoundException());

      await expect(
        service.completeUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(UploadNotFoundException);
      expect(manager.update).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
    });

    it('should recover a complete whose object the storage already assembled', async () => {
      const mocks = await setup();
      const { service, manager, storageService, queue } = mocks;
      readyToComplete(mocks);
      storageService.listParts.mockRejectedValue(new UploadNotFoundException());

      await service.completeUpload(USER_ID, 'video-1');

      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
      expect(manager.update).toHaveBeenCalledWith(
        Video,
        'video-1',
        expect.objectContaining({ status: VideoStatus.PROCESSANDO }),
      );
      expect(queue.enqueue).toHaveBeenCalled();
    });

    it('should throw UPLOAD_INCOMPLETE and keep the multipart when a part is missing', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockResolvedValue(makeVideo());
      storageService.listParts.mockResolvedValue([fullParts()[0]]);

      await expect(
        service.completeUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(UploadIncompleteException);
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
      expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
      expect(manager.update).not.toHaveBeenCalled();
    });

    it('should throw UPLOAD_INCOMPLETE when a part has a size different from the signed one', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockResolvedValue(makeVideo());
      const parts = fullParts();
      parts[1] = { ...parts[1], size: parts[1].size - 1 };
      storageService.listParts.mockResolvedValue(parts);

      await expect(
        service.completeUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(UploadIncompleteException);
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('should delete the object, commit erro/SIZE_MISMATCH and only then throw', async () => {
      const mocks = await setup();
      const { service, manager, dataSource, storageService, queue } = mocks;
      readyToComplete(mocks, 99999999);

      await expect(
        service.completeUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(UploadSizeMismatchException);
      expect(storageService.deleteObject).toHaveBeenCalledWith(
        'videos/video-1/original',
        expect.any(AbortSignal),
      );
      expect(manager.update).toHaveBeenCalledWith(Video, 'video-1', {
        status: VideoStatus.ERRO,
        failure_reason: 'SIZE_MISMATCH',
        upload_id: null,
      });
      // The transaction callback resolved (commit), so `erro` is not rolled back.
      await expect(
        dataSource.transaction.mock.results[0].value,
      ).resolves.toEqual(expect.objectContaining({ sizeMismatch: true }));
      expect(queue.enqueue).not.toHaveBeenCalled();
    });

    it('should not propagate an enqueue failure', async () => {
      const mocks = await setup();
      const { service, manager, queue } = mocks;
      readyToComplete(mocks);
      queue.enqueue.mockRejectedValue(new Error('valkey down'));

      const result = await service.completeUpload(USER_ID, 'video-1');

      expect(result.status).toBe(VideoStatus.PROCESSANDO);
      expect(manager.update).toHaveBeenCalledTimes(1);
    });

    it('should answer in processando after VIDEO_ENQUEUE_TIMEOUT_MS when the enqueue hangs (Valkey down)', async () => {
      jest.useFakeTimers();
      const errorLog = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        const mocks = await setup();
        const { service, queue } = mocks;
        readyToComplete(mocks);
        queue.enqueue.mockReturnValue(new Promise<void>(() => undefined));

        let settled = false;
        const result = service
          .completeUpload(USER_ID, 'video-1')
          .finally(() => {
            settled = true;
          });
        await jest.advanceTimersByTimeAsync(VIDEO_ENQUEUE_TIMEOUT_MS - 1);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);

        await expect(result).resolves.toMatchObject({
          status: VideoStatus.PROCESSANDO,
        });
        expect(errorLog).toHaveBeenCalledWith(
          'Could not enqueue processing of video video-1; the sweeper will retry',
          expect.stringContaining(`${VIDEO_ENQUEUE_TIMEOUT_MS} ms`),
        );
      } finally {
        jest.useRealTimers();
        errorLog.mockRestore();
      }
    });

    it('should not leave the enqueue timer behind when the enqueue answers', async () => {
      jest.useFakeTimers();
      try {
        const mocks = await setup();
        readyToComplete(mocks);

        await mocks.service.completeUpload(USER_ID, 'video-1');

        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should throw VIDEO_NOT_FOUND without opening a transaction when the user has no channel', async () => {
      const { service, channelsService, dataSource } = await setup();
      channelsService.findByUserId.mockResolvedValue(null);

      await expect(
        service.completeUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('should bound the lock wait with SET LOCAL lock_timeout before the SELECT FOR UPDATE', async () => {
      const mocks = await setup();
      const { service, manager } = mocks;
      readyToComplete(mocks);

      await service.completeUpload(USER_ID, 'video-1');

      expect(manager.query).toHaveBeenCalledWith(
        "SET LOCAL lock_timeout = '10s'",
      );
      expect(manager.query.mock.invocationCallOrder[0]).toBeLessThan(
        manager.findOne.mock.invocationCallOrder[0],
      );
    });

    it('should map lock_not_available (55P03) to UPLOAD_IN_PROGRESS without touching the storage', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockRejectedValue(makeDriverError('55P03'));

      const result = service.completeUpload(USER_ID, 'video-1');

      await expect(result).rejects.toBeInstanceOf(UploadInProgressException);
      await expect(result).rejects.toMatchObject({
        errorCode: 'UPLOAD_IN_PROGRESS',
        httpStatus: 409,
      });
      expect(storageService.listParts).not.toHaveBeenCalled();
    });

    it('should propagate other database errors of the lock as they are', async () => {
      const { service, manager } = await setup();
      const deadlock = makeDriverError('40P01');
      manager.findOne.mockRejectedValue(deadlock);

      await expect(service.completeUpload(USER_ID, 'video-1')).rejects.toBe(
        deadlock,
      );
    });

    it('should give every storage call under the lock its own deadline', async () => {
      const mocks = await setup();
      const { service, storageService } = mocks;
      readyToComplete(mocks);
      const timeout = jest.spyOn(AbortSignal, 'timeout');

      await service.completeUpload(USER_ID, 'video-1');

      expect(timeout).toHaveBeenCalledTimes(3);
      expect(timeout).toHaveBeenCalledWith(STORAGE_REQUEST_TIMEOUT_MS);
      const [, , listSignal] = storageService.listParts.mock.calls[0];
      const [, headSignal] = storageService.headObject.mock.calls[0];
      expect(listSignal).toBeInstanceOf(AbortSignal);
      expect(headSignal).toBeInstanceOf(AbortSignal);
      expect(listSignal).not.toBe(headSignal);
      timeout.mockRestore();
    });

    it('should propagate STORAGE_TIMEOUT without writing or enqueueing', async () => {
      const mocks = await setup();
      const { service, manager, storageService, queue } = mocks;
      readyToComplete(mocks);
      storageService.completeMultipartUpload.mockRejectedValue(
        new StorageTimeoutException(),
      );

      await expect(
        service.completeUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(StorageTimeoutException);
      expect(manager.update).not.toHaveBeenCalled();
      expect(queue.enqueue).not.toHaveBeenCalled();
    });

    it('should throw VIDEO_NOT_FOUND when the locked lookup finds no owned row', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockResolvedValue(null);

      await expect(
        service.completeUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(storageService.listParts).not.toHaveBeenCalled();
    });
  });

  describe('abortUpload', () => {
    it('should lock the row, abort the multipart and delete the draft', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockResolvedValue(makeVideo());

      await service.abortUpload(USER_ID, 'video-1');

      expect(manager.findOne).toHaveBeenCalledWith(Video, {
        where: { id: 'video-1', channel_id: CHANNEL.id },
        lock: { mode: 'pessimistic_write' },
      });
      expect(storageService.abortMultipartUpload).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
        expect.any(AbortSignal),
      );
      expect(manager.delete).toHaveBeenCalledWith(Video, 'video-1');
    });

    it('should keep the draft and propagate STORAGE_TIMEOUT when the abort runs past its deadline', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockResolvedValue(makeVideo());
      storageService.abortMultipartUpload.mockRejectedValue(
        new StorageTimeoutException(),
      );

      await expect(
        service.abortUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(StorageTimeoutException);
      expect(manager.delete).not.toHaveBeenCalled();
    });

    it('should throw INVALID_VIDEO_STATE for a video already processing', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSANDO, upload_id: null }),
      );

      await expect(
        service.abortUpload(USER_ID, 'video-1'),
      ).rejects.toBeInstanceOf(InvalidVideoStateException);
      expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
    });

    it('should still delete the draft when the upload is already gone', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockResolvedValue(makeVideo());
      storageService.abortMultipartUpload.mockRejectedValue(
        new UploadNotFoundException(),
      );

      await expect(
        service.abortUpload(USER_ID, 'video-1'),
      ).resolves.toBeUndefined();
      expect(manager.delete).toHaveBeenCalledWith(Video, 'video-1');
    });

    it('should keep the draft and rethrow other storage errors', async () => {
      const { service, manager, storageService } = await setup();
      manager.findOne.mockResolvedValue(makeVideo());
      storageService.abortMultipartUpload.mockRejectedValue(
        new Error('storage unavailable'),
      );

      await expect(service.abortUpload(USER_ID, 'video-1')).rejects.toThrow(
        'storage unavailable',
      );
      expect(manager.delete).not.toHaveBeenCalled();
    });
  });

  describe('findBySlugForOwner', () => {
    it('should look the video up within the owner channel', async () => {
      const { service, videoRepository } = await setup();
      const video = makeVideo();
      videoRepository.findOneBy.mockResolvedValue(video);

      await expect(
        service.findBySlugForOwner(USER_ID, video.slug),
      ).resolves.toBe(video);
      expect(videoRepository.findOneBy).toHaveBeenCalledWith({
        slug: video.slug,
        channel_id: CHANNEL.id,
      });
    });

    it('should throw VIDEO_NOT_FOUND for a video of another channel', async () => {
      const { service, videoRepository } = await setup();
      videoRepository.findOneBy.mockResolvedValue(null);

      await expect(
        service.findBySlugForOwner(USER_ID, 'AbCdEfGhIjK'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });
});
