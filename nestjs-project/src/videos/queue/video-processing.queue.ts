import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Queue } from 'bullmq';
import videoConfig from '../../config/video.config';
import {
  PROCESS_VIDEO_JOB,
  ProcessVideoJobData,
  VIDEO_PROCESSING_BACKOFF_DELAY_MS,
  VIDEO_PROCESSING_FAILED_JOBS_KEPT,
  VIDEO_PROCESSING_QUEUE,
} from './video-queue.constants';

/**
 * Producer of the `video-processing` queue. The job id is the video id, so a
 * video never has more than one processing job at a time (dedup).
 */
@Injectable()
export class VideoProcessingQueue {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<ProcessVideoJobData>,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  async enqueue(videoId: string): Promise<void> {
    await this.queue.add(
      PROCESS_VIDEO_JOB,
      { videoId },
      {
        jobId: videoId,
        attempts: this.config.processingAttempts,
        backoff: {
          type: 'exponential',
          delay: VIDEO_PROCESSING_BACKOFF_DELAY_MS,
        },
        removeOnComplete: true,
        removeOnFail: VIDEO_PROCESSING_FAILED_JOBS_KEPT,
      },
    );
  }

  /**
   * Enqueues the video only when the queue has no job for it in any state
   * (waiting, delayed, active, failed…): returns `true` when it added one.
   * An existing job is never touched. A job added meanwhile by someone else
   * is not duplicated either: `jobId = videoId` makes the add a no-op.
   */
  async enqueueIfMissing(videoId: string): Promise<boolean> {
    if (await this.queue.getJob(videoId)) {
      return false;
    }
    await this.enqueue(videoId);
    return true;
  }

  /**
   * Re-enqueues a video for processing. Returns `false` without touching the
   * job when it is currently being processed (an active job cannot be removed);
   * otherwise replaces any previous job with a fresh one and returns `true`.
   */
  async requeue(videoId: string): Promise<boolean> {
    const job = await this.queue.getJob(videoId);
    if (job) {
      if ((await job.getState()) === 'active') {
        return false;
      }
      await job.remove();
    }
    await this.enqueue(videoId);
    return true;
  }
}
