import { registerAs } from '@nestjs/config';

/** BullMQ prefix used when `QUEUE_PREFIX` is absent (also the test setup's fallback). */
export const DEFAULT_QUEUE_PREFIX = 'streamtube';

export default registerAs('queue', () => ({
  host: process.env.QUEUE_HOST ?? 'valkey',
  port: parseInt(process.env.QUEUE_PORT ?? '6379', 10),
  prefix: process.env.QUEUE_PREFIX ?? DEFAULT_QUEUE_PREFIX,
}));
