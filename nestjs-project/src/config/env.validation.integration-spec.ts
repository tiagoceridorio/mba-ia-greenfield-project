import { envValidationSchema } from './env.validation';

const requiredEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  STORAGE_PUBLIC_ENDPOINT: 'http://localhost:9000',
  STORAGE_ACCESS_KEY: 'access-key',
  STORAGE_SECRET_KEY: 'secret-key',
};

interface ValidatedEnv {
  SWAGGER_ENABLED: string;
  STORAGE_INTERNAL_ENDPOINT: string;
  STORAGE_REGION: string;
  STORAGE_BUCKET: string;
  STORAGE_INTERNAL_URL_TTL_SECONDS: number;
  STORAGE_PUBLIC_URL_TTL_SECONDS: number;
  QUEUE_HOST: string;
  QUEUE_PORT: number;
  QUEUE_PREFIX: string;
  VIDEO_PART_SIZE_BYTES: number;
  VIDEO_PROCESSING_TIMEOUT_MS: number;
  VIDEO_PROCESSING_ATTEMPTS: number;
  VIDEO_SWEEP_INTERVAL_MS: number;
  VIDEO_STALE_UPLOAD_HOURS: number;
  VIDEO_SCRATCH_DIR: string;
}

const validateRaw = (env: Record<string, string>) => {
  const result = envValidationSchema.validate(env, {
    allowUnknown: true,
    abortEarly: false,
  });
  return { error: result.error, value: result.value as ValidatedEnv };
};

const validate = (env: Record<string, string>) =>
  validateRaw({ ...requiredEnv, ...env });

const withoutKey = (key: keyof typeof requiredEnv) => {
  const env: Record<string, string> = { ...requiredEnv };
  delete env[key];
  return env;
};

describe('envValidationSchema — SWAGGER_ENABLED', () => {
  it('should reject SWAGGER_ENABLED with an invalid value', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'invalid' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('SWAGGER_ENABLED');
  });

  it('should accept SWAGGER_ENABLED=true', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'true' });
    expect(error).toBeUndefined();
  });

  it('should accept SWAGGER_ENABLED=false', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'false' });
    expect(error).toBeUndefined();
  });

  it('should apply default false when SWAGGER_ENABLED is not set', () => {
    const { value, error } = validate({});
    expect(error).toBeUndefined();
    expect(value.SWAGGER_ENABLED).toBe('false');
  });
});

describe('envValidationSchema — storage, queue and video keys', () => {
  describe('required keys', () => {
    it.each([
      'STORAGE_ACCESS_KEY',
      'STORAGE_SECRET_KEY',
      'STORAGE_PUBLIC_ENDPOINT',
    ] as const)('should reject the env when %s is missing', (key) => {
      const { error } = validateRaw(withoutKey(key));

      expect(error).toBeDefined();
      expect(error!.message).toContain(key);
    });

    it('should reject a STORAGE_PUBLIC_ENDPOINT that is not a uri', () => {
      const { error } = validate({ STORAGE_PUBLIC_ENDPOINT: 'not a uri' });

      expect(error).toBeDefined();
      expect(error!.message).toContain('STORAGE_PUBLIC_ENDPOINT');
    });
  });

  describe('defaults', () => {
    it('should apply storage defaults using Compose service names', () => {
      const { value, error } = validate({});

      expect(error).toBeUndefined();
      expect(value.STORAGE_INTERNAL_ENDPOINT).toBe('http://minio:9000');
      expect(value.STORAGE_REGION).toBe('us-east-1');
      expect(value.STORAGE_BUCKET).toBe('streamtube-videos');
      expect(value.STORAGE_INTERNAL_URL_TTL_SECONDS).toBe(21600);
      expect(value.STORAGE_PUBLIC_URL_TTL_SECONDS).toBe(900);
    });

    it('should apply queue defaults', () => {
      const { value, error } = validate({});

      expect(error).toBeUndefined();
      expect(value.QUEUE_HOST).toBe('valkey');
      expect(value.QUEUE_PORT).toBe(6379);
      expect(value.QUEUE_PREFIX).toBe('streamtube');
    });

    it('should apply video defaults', () => {
      const { value, error } = validate({});

      expect(error).toBeUndefined();
      expect(value.VIDEO_PART_SIZE_BYTES).toBe(67108864);
      expect(value.VIDEO_PROCESSING_TIMEOUT_MS).toBe(7200000);
      expect(value.VIDEO_PROCESSING_ATTEMPTS).toBe(3);
      expect(value.VIDEO_SWEEP_INTERVAL_MS).toBe(900000);
      expect(value.VIDEO_STALE_UPLOAD_HOURS).toBe(24);
      expect(value.VIDEO_SCRATCH_DIR).toBe('/var/tmp/streamtube');
    });

    it('should convert numeric strings coming from the environment', () => {
      const { value, error } = validate({
        QUEUE_PORT: '6380',
        VIDEO_PROCESSING_ATTEMPTS: '5',
      });

      expect(error).toBeUndefined();
      expect(value.QUEUE_PORT).toBe(6380);
      expect(value.VIDEO_PROCESSING_ATTEMPTS).toBe(5);
    });
  });

  describe('processing timeout × internal URL TTL', () => {
    it('should reject a timeout equal to the internal URL TTL', () => {
      const { error } = validate({
        VIDEO_PROCESSING_TIMEOUT_MS: '21600000',
        STORAGE_INTERNAL_URL_TTL_SECONDS: '21600',
      });

      expect(error).toBeDefined();
      expect(error!.message).toContain('VIDEO_PROCESSING_TIMEOUT_MS');
      expect(error!.message).toContain('STORAGE_INTERNAL_URL_TTL_SECONDS');
    });

    it('should reject a timeout longer than the internal URL TTL', () => {
      const { error } = validate({
        VIDEO_PROCESSING_TIMEOUT_MS: '7200000',
        STORAGE_INTERNAL_URL_TTL_SECONDS: '3600',
      });

      expect(error).toBeDefined();
      expect(error!.message).toContain('VIDEO_PROCESSING_TIMEOUT_MS');
    });

    it('should accept a timeout shorter than the internal URL TTL', () => {
      const { error } = validate({
        VIDEO_PROCESSING_TIMEOUT_MS: '21599999',
        STORAGE_INTERNAL_URL_TTL_SECONDS: '21600',
      });

      expect(error).toBeUndefined();
    });
  });

  describe('multipart part size', () => {
    it('should reject a 1 MiB part size (below the 5 MiB S3 minimum)', () => {
      const { error } = validate({ VIDEO_PART_SIZE_BYTES: '1048576' });

      expect(error).toBeDefined();
      expect(error!.message).toContain('VIDEO_PART_SIZE_BYTES');
    });

    it('should accept the 5 MiB minimum part size for the fixed 10 GiB ceiling', () => {
      const { error } = validate({ VIDEO_PART_SIZE_BYTES: '5242880' });

      expect(error).toBeUndefined();
    });
  });

  describe('upload size ceiling', () => {
    it('should not expose VIDEO_MAX_SIZE_BYTES: the 10 GiB ceiling is a fixed constant', () => {
      const { value, error } = validate({});

      expect(error).toBeUndefined();
      expect(value).not.toHaveProperty('VIDEO_MAX_SIZE_BYTES');
    });
  });
});
