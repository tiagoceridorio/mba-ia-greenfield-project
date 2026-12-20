import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, type FindOptionsWhere, type Repository } from 'typeorm';
import videoConfig from '../config/video.config';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VideoProcessingQueue } from '../videos/queue/video-processing.queue';
import { VIDEO_STORAGE_PREFIX } from '../videos/videos.constants';

const MS_PER_HOUR = 60 * 60 * 1000;

export interface StaleUploadsResult {
  abortedUploads: number;
  deletedDrafts: number;
}

export interface SweepResult extends StaleUploadsResult {
  requeuedVideos: number;
}

/**
 * Periodic cleanup run by the `video-maintenance` queue (phase-03-videos/TD-03,
 * TD-08). `now` is a parameter so the cut-offs can be tested without waiting.
 *
 * This is a background task: a failure on one upload or video is logged and
 * the sweep moves on; whatever was left behind is picked up on the next run.
 */
@Injectable()
export class VideoSweeperService {
  private readonly logger = new Logger(VideoSweeperService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    private readonly processingQueue: VideoProcessingQueue,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  async sweep(now: Date): Promise<SweepResult> {
    const uploads = await this.abortStaleUploads(now);
    const requeuedVideos = await this.requeueStuckProcessing(now);
    this.logger.log(
      `sweep done: ${uploads.abortedUploads} multipart upload(s) aborted, ` +
        `${uploads.deletedDrafts} draft(s) removed, ` +
        `${requeuedVideos} video(s) re-enqueued`,
    );
    return { ...uploads, requeuedVideos };
  }

  /**
   * Aborts multipart uploads under `videos/` started before the cut-off and
   * removes the drafts that can no longer be completed: the ones whose upload
   * was just aborted, and old ones whose upload is no longer listed.
   */
  async abortStaleUploads(now: Date): Promise<StaleUploadsResult> {
    const cutoff = new Date(
      now.getTime() - this.config.staleUploadHours * MS_PER_HOUR,
    );
    const uploads =
      await this.storage.listMultipartUploads(VIDEO_STORAGE_PREFIX);

    const abortedUploadIds = new Set<string>();
    const pendingUploadIds = new Set<string>();
    for (const upload of uploads) {
      if (upload.initiated >= cutoff) {
        pendingUploadIds.add(upload.uploadId);
        continue;
      }
      try {
        await this.storage.abortMultipartUpload(upload.key, upload.uploadId);
        abortedUploadIds.add(upload.uploadId);
      } catch (error) {
        // Keep its draft: the upload still exists and is retried next run.
        pendingUploadIds.add(upload.uploadId);
        this.logger.error(
          `could not abort multipart upload ${upload.uploadId} (${upload.key})`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }

    const where: FindOptionsWhere<Video>[] = [
      { status: VideoStatus.RASCUNHO, created_at: LessThan(cutoff) },
    ];
    if (abortedUploadIds.size > 0) {
      where.push({
        status: VideoStatus.RASCUNHO,
        upload_id: In([...abortedUploadIds]),
      });
    }
    const candidates = await this.videoRepository.find({
      where,
      select: { id: true, upload_id: true },
    });
    const draftIds = candidates
      .filter(
        (draft) =>
          draft.upload_id === null ||
          abortedUploadIds.has(draft.upload_id) ||
          !pendingUploadIds.has(draft.upload_id),
      )
      .map((draft) => draft.id);

    let deletedDrafts = 0;
    if (draftIds.length > 0) {
      // `status` again: a draft completed meanwhile is no longer a draft.
      const result = await this.videoRepository.delete({
        id: In(draftIds),
        status: VideoStatus.RASCUNHO,
      });
      deletedDrafts = result.affected ?? 0;
    }
    return { abortedUploads: abortedUploadIds.size, deletedDrafts };
  }

  /**
   * Re-enqueues videos stuck in `processando` for longer than the processing
   * timeout (a lost job, or an enqueue that failed after the status update).
   * A video whose job is running is left alone.
   */
  async requeueStuckProcessing(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - this.config.processingTimeoutMs);
    const stuck = await this.videoRepository.find({
      where: {
        status: VideoStatus.PROCESSANDO,
        processing_started_at: LessThan(cutoff),
      },
      select: { id: true },
    });

    let requeued = 0;
    for (const { id } of stuck) {
      try {
        if (!(await this.processingQueue.requeue(id))) continue;
        await this.videoRepository.update(
          { id, status: VideoStatus.PROCESSANDO },
          { processing_started_at: now },
        );
        requeued += 1;
      } catch (error) {
        this.logger.error(
          `could not re-enqueue video ${id}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
    }
    return requeued;
  }
}
