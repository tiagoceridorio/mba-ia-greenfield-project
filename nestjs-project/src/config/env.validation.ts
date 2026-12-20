import * as Joi from 'joi';
import { VIDEO_MAX_SIZE_BYTES } from '../videos/videos.constants';

const MIN_PART_SIZE_BYTES = 5 * 1024 * 1024;
const MAX_MULTIPART_PARTS = 10000;

interface VideoEnvLimits {
  STORAGE_INTERNAL_URL_TTL_SECONDS: number;
  VIDEO_PART_SIZE_BYTES: number;
  VIDEO_PROCESSING_TIMEOUT_MS: number;
}

const validateVideoLimits: Joi.CustomValidator<VideoEnvLimits> = (
  value,
  helpers,
) => {
  if (
    value.VIDEO_PROCESSING_TIMEOUT_MS >=
    value.STORAGE_INTERNAL_URL_TTL_SECONDS * 1000
  ) {
    return helpers.message({
      custom:
        '"VIDEO_PROCESSING_TIMEOUT_MS" must be lower than "STORAGE_INTERNAL_URL_TTL_SECONDS" * 1000',
    });
  }
  // The ceiling is the fixed VIDEO_MAX_SIZE_BYTES (10 GiB); only the part size
  // comes from the environment. With the 5 MiB minimum part this needs 2048
  // parts, so the rule guards future changes to either constant.
  if (
    Math.ceil(VIDEO_MAX_SIZE_BYTES / value.VIDEO_PART_SIZE_BYTES) >
    MAX_MULTIPART_PARTS
  ) {
    return helpers.message({
      custom: `"VIDEO_PART_SIZE_BYTES" must split ${VIDEO_MAX_SIZE_BYTES} bytes into at most ${MAX_MULTIPART_PARTS} parts`,
    });
  }
  return value;
};

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),
  PORT: Joi.number().port().default(3000),
  DB_HOST: Joi.string().default('localhost'),
  DB_PORT: Joi.number().default(5432),
  DB_USERNAME: Joi.string().required(),
  DB_PASSWORD: Joi.string().required(),
  DB_NAME: Joi.string().required(),
  JWT_SECRET: Joi.string().required(),
  JWT_REFRESH_SECRET: Joi.string().required(),
  JWT_ACCESS_EXPIRATION: Joi.string().default('15m'),
  JWT_REFRESH_EXPIRATION: Joi.string().default('7d'),
  CONFIRMATION_TOKEN_EXPIRATION_HOURS: Joi.number().default(1),
  PASSWORD_RESET_TOKEN_EXPIRATION_HOURS: Joi.number().default(1),
  APP_URL: Joi.string().uri().default('http://localhost:3000'),
  MAIL_HOST: Joi.string().default('mailpit'),
  MAIL_PORT: Joi.number().default(1025),
  MAIL_FROM: Joi.string().default('"StreamTube" <noreply@streamtube.com>'),
  SWAGGER_ENABLED: Joi.string().valid('true', 'false').default('false'),
  STORAGE_INTERNAL_ENDPOINT: Joi.string().uri().default('http://minio:9000'),
  STORAGE_PUBLIC_ENDPOINT: Joi.string().uri().required(),
  STORAGE_REGION: Joi.string().default('us-east-1'),
  STORAGE_ACCESS_KEY: Joi.string().required(),
  STORAGE_SECRET_KEY: Joi.string().required(),
  STORAGE_BUCKET: Joi.string().default('streamtube-videos'),
  STORAGE_INTERNAL_URL_TTL_SECONDS: Joi.number()
    .integer()
    .positive()
    .default(21600),
  STORAGE_PUBLIC_URL_TTL_SECONDS: Joi.number()
    .integer()
    .positive()
    .default(900),
  QUEUE_HOST: Joi.string().default('valkey'),
  QUEUE_PORT: Joi.number().port().default(6379),
  QUEUE_PREFIX: Joi.string().default('streamtube'),
  VIDEO_PART_SIZE_BYTES: Joi.number()
    .integer()
    .min(MIN_PART_SIZE_BYTES)
    .default(67108864),
  VIDEO_PROCESSING_TIMEOUT_MS: Joi.number()
    .integer()
    .positive()
    .default(7200000),
  VIDEO_PROCESSING_ATTEMPTS: Joi.number().integer().min(1).default(3),
  VIDEO_SWEEP_INTERVAL_MS: Joi.number().integer().positive().default(900000),
  VIDEO_STALE_UPLOAD_HOURS: Joi.number().integer().positive().default(24),
  VIDEO_SCRATCH_DIR: Joi.string().default('/var/tmp/streamtube'),
}).custom(validateVideoLimits, 'video upload and processing limits');
