import { registerAs } from '@nestjs/config';

/** Bucket used when `STORAGE_BUCKET` is absent (also the test setup's fallback). */
export const DEFAULT_STORAGE_BUCKET = 'streamtube-videos';

export default registerAs('storage', () => ({
  internalEndpoint:
    process.env.STORAGE_INTERNAL_ENDPOINT ?? 'http://minio:9000',
  publicEndpoint: process.env.STORAGE_PUBLIC_ENDPOINT!,
  region: process.env.STORAGE_REGION ?? 'us-east-1',
  accessKeyId: process.env.STORAGE_ACCESS_KEY!,
  secretAccessKey: process.env.STORAGE_SECRET_KEY!,
  bucket: process.env.STORAGE_BUCKET ?? DEFAULT_STORAGE_BUCKET,
  internalUrlTtlSeconds: parseInt(
    process.env.STORAGE_INTERNAL_URL_TTL_SECONDS ?? '21600',
    10,
  ),
  publicUrlTtlSeconds: parseInt(
    process.env.STORAGE_PUBLIC_URL_TTL_SECONDS ?? '900',
    10,
  ),
}));
