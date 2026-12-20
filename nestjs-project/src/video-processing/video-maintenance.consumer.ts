import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  SWEEP_VIDEOS_JOB,
  VIDEO_MAINTENANCE_QUEUE,
} from '../videos/queue/video-queue.constants';
import { type SweepResult, VideoSweeperService } from './video-sweeper.service';

/**
 * Consumer of the `video-maintenance` queue, registered only by the
 * `WorkerModule` (phase-03-videos/TD-05). Its jobs come from the
 * `video-sweeper` job scheduler (phase-03-videos/TD-03).
 */
@Processor(VIDEO_MAINTENANCE_QUEUE)
export class VideoMaintenanceConsumer extends WorkerHost {
  private readonly logger = new Logger(VideoMaintenanceConsumer.name);

  constructor(private readonly sweeper: VideoSweeperService) {
    super();
  }

  async process(job: Job): Promise<SweepResult> {
    if (job.name !== SWEEP_VIDEOS_JOB) {
      throw new Error(
        `unknown job "${job.name}" on queue "${VIDEO_MAINTENANCE_QUEUE}"`,
      );
    }
    return this.sweeper.sweep(new Date());
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job | undefined, error: Error): void {
    this.logger.error(
      `job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`,
      error.stack,
    );
  }

  /** Without a listener, an `error` event (e.g. Valkey down) crashes the process. */
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      `queue "${VIDEO_MAINTENANCE_QUEUE}" error: ${error.message}`,
      error.stack,
    );
  }
}
