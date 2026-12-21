import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import {
  DataSource,
  type EntityManager,
  QueryFailedError,
  Repository,
} from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import {
  MediaNotFoundException,
  UploadNotFoundException,
} from '../storage/storage.exceptions';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoProcessingQueue } from './queue/video-processing.queue';
import { generateSlug } from './slug.util';
import {
  originalObjectKey,
  SLUG_MAX_ATTEMPTS,
  STORAGE_REQUEST_TIMEOUT_MS,
  VIDEO_ENQUEUE_TIMEOUT_MS,
  VIDEO_FAILURE_REASONS,
  VIDEO_ROW_LOCK_TIMEOUT,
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

const PG_UNIQUE_VIOLATION = '23505';
const PG_LOCK_NOT_AVAILABLE = '55P03';
const SLUG_COLUMN = 'slug';

/** Fields of the `pg` driver error read here (`pg` ships no type declarations). */
interface PgDriverError extends Error {
  code?: string;
  detail?: string;
}

function isSlugUniqueViolation(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const { code, detail } = (err as QueryFailedError<PgDriverError>).driverError;
  return (
    code === PG_UNIQUE_VIOLATION &&
    typeof detail === 'string' &&
    detail.includes(`(${SLUG_COLUMN})`)
  );
}

function isLockNotAvailable(err: unknown): boolean {
  return (
    err instanceof QueryFailedError &&
    (err as QueryFailedError<PgDriverError>).driverError.code ===
      PG_LOCK_NOT_AVAILABLE
  );
}

/**
 * Deadline of one storage request made under the row lock. Read at call
 * time, so each request gets its own `STORAGE_REQUEST_TIMEOUT_MS`.
 */
function storageDeadline(): AbortSignal {
  return AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS);
}

export interface CreateDraftInput {
  filename: string;
  size_bytes: number;
  mime_type: string;
}

export interface DraftUpload {
  id: string;
  slug: string;
  status: VideoStatus;
  part_size: number;
  part_count: number;
}

export interface SignedPart {
  part_number: number;
  url: string;
  content_length: number;
  expires_in: number;
}

interface CompleteOutcome {
  video: Video;
  /** The stored size differed: the video was moved to `erro`. */
  sizeMismatch: boolean;
}

/**
 * Orchestrates the direct-to-storage upload: the API only opens, signs,
 * completes and aborts the multipart upload — no video byte goes through it.
 */
@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly dataSource: DataSource,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    private readonly videoProcessingQueue: VideoProcessingQueue,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
    @Inject(storageConfig.KEY)
    private readonly storage: ConfigType<typeof storageConfig>,
  ) {}

  async createDraft(
    userId: string,
    input: CreateDraftInput,
  ): Promise<DraftUpload> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new ChannelNotFoundException();
    }

    const id = randomUUID();
    const originalKey = originalObjectKey(id);
    const uploadId = await this.storageService.createMultipartUpload(
      originalKey,
      input.mime_type,
    );

    let slug: string;
    try {
      slug = await this.insertDraft({
        id,
        channel_id: channel.id,
        status: VideoStatus.RASCUNHO,
        original_filename: input.filename,
        declared_size_bytes: input.size_bytes,
        upload_id: uploadId,
        original_key: originalKey,
      });
    } catch (err) {
      await this.abortOrphanMultipart(originalKey, uploadId);
      throw err;
    }

    return {
      id,
      slug,
      status: VideoStatus.RASCUNHO,
      part_size: this.config.partSizeBytes,
      part_count: this.partCount(input.size_bytes),
    };
  }

  async signPart(
    userId: string,
    id: string,
    partNumber: number,
  ): Promise<SignedPart> {
    const video = await this.findUploadingVideo(userId, id);
    const partCount = this.partCount(video.declared_size_bytes);
    if (
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > partCount
    ) {
      throw new InvalidPartNumberException(partCount);
    }

    // Signing is local; without this an aborted or expired upload would get a
    // URL that the storage then rejects.
    await this.storageService.assertMultipartUploadExists(
      video.original_key,
      video.upload_id!,
    );
    const contentLength = this.partSize(video.declared_size_bytes, partNumber);
    const url = await this.storageService.presignUploadPart(
      video.original_key,
      video.upload_id!,
      partNumber,
      contentLength,
    );
    return {
      part_number: partNumber,
      url,
      content_length: contentLength,
      expires_in: this.storage.publicUrlTtlSeconds,
    };
  }

  /**
   * Runs under a row lock (`SELECT … FOR UPDATE`) held until the status is
   * written, so concurrent completes and aborts of the same video are
   * serialized: whoever comes second re-reads the status and gets
   * `INVALID_VIDEO_STATE` instead of a storage `NoSuchUpload`.
   *
   * Nothing under the lock waits forever: every storage request has its own
   * `STORAGE_REQUEST_TIMEOUT_MS` (past it, `StorageTimeoutException` and the
   * transaction rolls back), and waiting for the lock is bounded by
   * `VIDEO_ROW_LOCK_TIMEOUT` (`UploadInProgressException`).
   */
  async completeUpload(userId: string, id: string): Promise<Video> {
    const channelId = await this.findOwnerChannelId(userId);

    const outcome = await this.dataSource.transaction(
      async (manager): Promise<CompleteOutcome> => {
        const video = await this.lockUploadingVideo(manager, channelId, id);
        const uploadId = video.upload_id!;

        await this.assembleUpload(video, uploadId);

        const { contentLength } = await this.storageService.headObject(
          video.original_key,
          storageDeadline(),
        );
        if (contentLength !== video.declared_size_bytes) {
          await this.storageService.deleteObject(
            video.original_key,
            storageDeadline(),
          );
          // Returned, not thrown: throwing here would roll the `erro` back.
          await manager.update(Video, video.id, {
            status: VideoStatus.ERRO,
            failure_reason: VIDEO_FAILURE_REASONS.SIZE_MISMATCH,
            upload_id: null,
          });
          return { video, sizeMismatch: true };
        }

        Object.assign(video, {
          status: VideoStatus.PROCESSANDO,
          upload_id: null,
          size_bytes: contentLength,
          processing_started_at: new Date(),
        });
        await manager.update(Video, video.id, {
          status: video.status,
          upload_id: null,
          size_bytes: video.size_bytes,
          processing_started_at: video.processing_started_at,
        });
        return { video, sizeMismatch: false };
      },
    );

    if (outcome.sizeMismatch) {
      throw new UploadSizeMismatchException();
    }
    // Enqueued after the commit: the worker must find the row in `processando`.
    await this.enqueueProcessing(outcome.video.id);
    return outcome.video;
  }
  /**
   * Lists the parts and completes the multipart upload. When the upload is
   * already gone but the original object exists, a previous `complete` reached
   * the storage and only its answer was lost (e.g. STORAGE_TIMEOUT after the
   * storage had assembled the object): the call is recovered instead of
   * leaving the draft stuck on UPLOAD_NOT_FOUND. The size check that follows
   * still validates the recovered object.
   */
  private async assembleUpload(video: Video, uploadId: string): Promise<void> {
    let parts: Awaited<ReturnType<StorageService['listParts']>>;
    try {
      parts = await this.storageService.listParts(
        video.original_key,
        uploadId,
        storageDeadline(),
      );
    } catch (error) {
      if (!(error instanceof UploadNotFoundException)) throw error;
      const assembled = await this.storageService
        .headObject(video.original_key, storageDeadline())
        .then(
          () => true,
          (headError: unknown) => {
            if (headError instanceof MediaNotFoundException) return false;
            throw headError;
          },
        );
      if (assembled) return;
      throw error;
    }

    if (!this.hasEveryPartWithSignedSize(video.declared_size_bytes, parts)) {
      throw new UploadIncompleteException();
    }

    await this.storageService.completeMultipartUpload(
      video.original_key,
      uploadId,
      parts.map(({ partNumber, etag }) => ({ partNumber, etag })),
      storageDeadline(),
    );
  }

  /**
   * Same row lock as `completeUpload`, so the two never interleave. The
   * existence check makes an expired upload answer `UPLOAD_NOT_FOUND` on every
   * storage: MinIO accepts aborting an unknown upload, AWS S3 does not.
   */
  async abortUpload(userId: string, id: string): Promise<void> {
    const channelId = await this.findOwnerChannelId(userId);
    await this.dataSource.transaction(async (manager) => {
      const video = await this.lockUploadingVideo(manager, channelId, id);
      try {
        await this.storageService.abortMultipartUpload(
          video.original_key,
          video.upload_id!,
          storageDeadline(),
        );
      } catch (error) {
        // Cancelling is idempotent for the caller: an upload that already
        // expired or was aborted leaves nothing to abort, but the draft must go.
        if (!(error instanceof UploadNotFoundException)) throw error;
      }
      await manager.delete(Video, video.id);
    });
  }

  async findBySlugForOwner(userId: string, slug: string): Promise<Video> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new VideoNotFoundException();
    }
    const video = await this.videoRepository.findOneBy({
      slug,
      channel_id: channel.id,
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  /** Inserts the draft, drawing a new slug whenever the UNIQUE constraint fires. */
  private async insertDraft(
    draft: Omit<Partial<Video>, 'slug'>,
  ): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      const slug = generateSlug();
      try {
        await this.videoRepository.insert({ ...draft, slug });
        return slug;
      } catch (err) {
        if (!isSlugUniqueViolation(err) || attempt >= SLUG_MAX_ATTEMPTS) {
          throw err;
        }
        this.logger.warn(`Slug collision on attempt ${attempt}; retrying`);
      }
    }
  }

  /**
   * The draft row is the only reference to the multipart upload; when it could
   * not be stored, the upload is aborted so no orphan parts are left behind.
   * The insert error is the one surfaced to the caller.
   */
  private async abortOrphanMultipart(
    key: string,
    uploadId: string,
  ): Promise<void> {
    try {
      await this.storageService.abortMultipartUpload(key, uploadId);
    } catch (abortErr) {
      this.logger.error(
        `Could not abort multipart upload ${uploadId} of ${key}`,
        abortErr instanceof Error ? abortErr.stack : String(abortErr),
      );
    }
  }

  /**
   * The video is already committed in `processando`; a failed enqueue is left
   * for the sweeper to re-enqueue (TD-08), so it must not fail the request.
   * With Valkey down the add does not fail fast (ioredis offline queue), so
   * the wait is bounded by `VIDEO_ENQUEUE_TIMEOUT_MS`. A late add that still
   * lands is harmless: `jobId = videoId` keeps one job per video.
   */
  private async enqueueProcessing(videoId: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `enqueue did not answer within ${VIDEO_ENQUEUE_TIMEOUT_MS} ms`,
            ),
          ),
        VIDEO_ENQUEUE_TIMEOUT_MS,
      );
    });
    try {
      // `race` subscribes to the add, so its late rejection is not unhandled.
      await Promise.race([this.videoProcessingQueue.enqueue(videoId), timeout]);
    } catch (err) {
      this.logger.error(
        `Could not enqueue processing of video ${videoId}; the sweeper will retry`,
        err instanceof Error ? err.stack : String(err),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async findOwnerChannelId(userId: string): Promise<string> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      throw new VideoNotFoundException();
    }
    return channel.id;
  }

  private async findUploadingVideo(userId: string, id: string): Promise<Video> {
    const channelId = await this.findOwnerChannelId(userId);
    const video = await this.videoRepository.findOneBy({
      id,
      channel_id: channelId,
    });
    return this.assertUploading(video);
  }

  /**
   * Locks the video row until the transaction ends, then checks its state.
   * `SET LOCAL` bounds the wait for a lock held by another complete/cancel and
   * lasts only until this transaction ends.
   */
  private async lockUploadingVideo(
    manager: EntityManager,
    channelId: string,
    id: string,
  ): Promise<Video> {
    await manager.query(`SET LOCAL lock_timeout = '${VIDEO_ROW_LOCK_TIMEOUT}'`);
    let video: Video | null;
    try {
      video = await manager.findOne(Video, {
        where: { id, channel_id: channelId },
        lock: { mode: 'pessimistic_write' },
      });
    } catch (err) {
      if (isLockNotAvailable(err)) {
        throw new UploadInProgressException();
      }
      throw err;
    }
    return this.assertUploading(video);
  }

  private assertUploading(video: Video | null): Video {
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.status !== VideoStatus.RASCUNHO || !video.upload_id) {
      throw new InvalidVideoStateException();
    }
    return video;
  }

  private partCount(sizeBytes: number): number {
    return Math.ceil(sizeBytes / this.config.partSizeBytes);
  }

  /** Every part is `partSizeBytes` long except the last, which holds the rest. */
  private partSize(sizeBytes: number, partNumber: number): number {
    const partCount = this.partCount(sizeBytes);
    if (partNumber < partCount) {
      return this.config.partSizeBytes;
    }
    return sizeBytes - (partCount - 1) * this.config.partSizeBytes;
  }

  private hasEveryPartWithSignedSize(
    sizeBytes: number,
    parts: { partNumber: number; size: number }[],
  ): boolean {
    const partCount = this.partCount(sizeBytes);
    if (parts.length !== partCount) {
      return false;
    }
    const sizeByNumber = new Map(parts.map((p) => [p.partNumber, p.size]));
    for (let partNumber = 1; partNumber <= partCount; partNumber++) {
      if (
        sizeByNumber.get(partNumber) !== this.partSize(sizeBytes, partNumber)
      ) {
        return false;
      }
    }
    return true;
  }
}
