import { registerAs } from '@nestjs/config';

export default registerAs('video', () => ({
  maxSizeBytes: parseInt(process.env.VIDEO_MAX_SIZE_BYTES ?? '10737418240', 10),
  partSizeBytes: parseInt(process.env.VIDEO_PART_SIZE_BYTES ?? '67108864', 10),
  processingTimeoutMs: parseInt(
    process.env.VIDEO_PROCESSING_TIMEOUT_MS ?? '7200000',
    10,
  ),
  processingAttempts: parseInt(
    process.env.VIDEO_PROCESSING_ATTEMPTS ?? '3',
    10,
  ),
  sweepIntervalMs: parseInt(
    process.env.VIDEO_SWEEP_INTERVAL_MS ?? '900000',
    10,
  ),
  staleUploadHours: parseInt(process.env.VIDEO_STALE_UPLOAD_HOURS ?? '24', 10),
  scratchDir: process.env.VIDEO_SCRATCH_DIR ?? '/var/tmp/streamtube',
}));
