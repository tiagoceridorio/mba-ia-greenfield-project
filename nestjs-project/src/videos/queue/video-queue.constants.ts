export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const PROCESS_VIDEO_JOB = 'process-video';

export const VIDEO_MAINTENANCE_QUEUE = 'video-maintenance';
export const SWEEP_VIDEOS_JOB = 'sweep-videos';
export const VIDEO_SWEEPER_SCHEDULER_ID = 'video-sweeper';

export const VIDEO_PROCESSING_BACKOFF_DELAY_MS = 10000;
export const VIDEO_PROCESSING_FAILED_JOBS_KEPT = 1000;
export const VIDEO_MAINTENANCE_FAILED_JOBS_KEPT = 100;

export interface ProcessVideoJobData {
  videoId: string;
}
