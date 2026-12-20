/**
 * Resources owned by the test suites, never by the development environment.
 * The database lives in the same Postgres of the Compose (`db`), created by
 * the Jest `globalSetup` (`global-setup.ts`); bucket and queue prefix are the
 * defaults for suites that do not pick their own.
 *
 * The only suite on the development resources is the full upload flow
 * (`test/videos-upload-flow.e2e-spec.ts`), because the `video-worker`
 * container reads them; it removes only what it creates.
 */
export const TEST_ENVIRONMENT = {
  DB_NAME: 'streamtube_test',
  STORAGE_BUCKET: 'streamtube-videos-test',
  QUEUE_PREFIX: 'streamtube-test',
} as const;
