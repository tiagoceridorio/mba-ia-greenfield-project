import { registerAs } from '@nestjs/config';

/** Database used when `DB_NAME` is absent (also the test setup's fallback). */
export const DEFAULT_DB_NAME = 'streamtube';

export default registerAs('database', () => ({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  username: process.env.DB_USERNAME || 'streamtube',
  password: process.env.DB_PASSWORD || 'streamtube',
  name: process.env.DB_NAME || DEFAULT_DB_NAME,
}));
