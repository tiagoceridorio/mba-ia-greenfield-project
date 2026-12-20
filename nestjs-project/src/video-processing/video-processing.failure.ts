import { VIDEO_PROCESSING_FAILURE_REASONS } from './video-processing.constants';

export type VideoProcessingFailureReason =
  (typeof VIDEO_PROCESSING_FAILURE_REASONS)[keyof typeof VIDEO_PROCESSING_FAILURE_REASONS];

/**
 * The file itself cannot be processed, so retrying will not help. The consumer
 * turns it into an `UnrecoverableError` and records `failure_reason`.
 */
export class VideoProcessingFailure extends Error {
  readonly recoverable = false as const;

  constructor(
    readonly reason: VideoProcessingFailureReason,
    options?: { cause?: unknown },
  ) {
    super(`video processing failed: ${reason}`, options);
    this.name = 'VideoProcessingFailure';
  }
}
