import { DEFAULT_DB_NAME } from '../config/database.config';
import { DEFAULT_QUEUE_PREFIX } from '../config/queue.config';
import { DEFAULT_STORAGE_BUCKET } from '../config/storage.config';
import { TEST_ENVIRONMENT } from './test-environment';

const MANAGED_KEYS = [
  'DB_NAME',
  'DB_DATABASE',
  'STORAGE_BUCKET',
  'QUEUE_PREFIX',
  'WORKER_DB_NAME',
  'WORKER_STORAGE_BUCKET',
  'WORKER_QUEUE_PREFIX',
] as const;

/** Evaluates the setup file again against the current `process.env`. */
function runSetup(): void {
  jest.isolateModules(() => {
    jest.requireActual('./setup-test-env');
  });
}

describe('setup-test-env', () => {
  const saved: Partial<Record<(typeof MANAGED_KEYS)[number], string>> = {};

  beforeEach(() => {
    for (const key of MANAGED_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of MANAGED_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it('should keep the environment values for the worker before switching to the test resources', () => {
    process.env.DB_NAME = 'dev_db';
    process.env.STORAGE_BUCKET = 'dev-bucket';
    process.env.QUEUE_PREFIX = 'dev-prefix';

    runSetup();

    expect(process.env.WORKER_DB_NAME).toBe('dev_db');
    expect(process.env.WORKER_STORAGE_BUCKET).toBe('dev-bucket');
    expect(process.env.WORKER_QUEUE_PREFIX).toBe('dev-prefix');
    expect(process.env.DB_NAME).toBe(TEST_ENVIRONMENT.DB_NAME);
    expect(process.env.DB_DATABASE).toBe(TEST_ENVIRONMENT.DB_NAME);
    expect(process.env.STORAGE_BUCKET).toBe(TEST_ENVIRONMENT.STORAGE_BUCKET);
    expect(process.env.QUEUE_PREFIX).toBe(TEST_ENVIRONMENT.QUEUE_PREFIX);
  });

  it('should fall back to the application defaults when the environment has no value', () => {
    runSetup();

    expect(process.env.WORKER_DB_NAME).toBe(DEFAULT_DB_NAME);
    expect(process.env.WORKER_STORAGE_BUCKET).toBe(DEFAULT_STORAGE_BUCKET);
    expect(process.env.WORKER_QUEUE_PREFIX).toBe(DEFAULT_QUEUE_PREFIX);
  });

  it('should keep WORKER_* values already set and never record the test resources as the worker ones', () => {
    process.env.DB_NAME = 'dev_db';
    process.env.WORKER_QUEUE_PREFIX = 'chosen-prefix';

    runSetup();
    runSetup();

    expect(process.env.WORKER_DB_NAME).toBe('dev_db');
    expect(process.env.WORKER_QUEUE_PREFIX).toBe('chosen-prefix');
    expect(process.env.WORKER_STORAGE_BUCKET).toBe(DEFAULT_STORAGE_BUCKET);
  });
});
