/**
 * Environment shared by every e2e suite. Runs after `dotenv/config`, so these
 * values win over `.env` (phase-03-videos/TD-12, TD-15).
 */

// The suites run inside the `nestjs-api` container, where `localhost:9000` is
// not MinIO. Presigned URLs are signed for this host and used from here.
process.env.STORAGE_PUBLIC_ENDPOINT = 'http://minio:9000';

// 5 MiB (the S3 minimum part size): the full-flow fixture needs several parts.
process.env.VIDEO_PART_SIZE_BYTES = '5242880';
