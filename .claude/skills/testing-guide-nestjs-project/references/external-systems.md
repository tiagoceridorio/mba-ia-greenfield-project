> Part of the `testing-guide-nestjs-project` skill (see `../SKILL.md`).

# External System Strategies

How each external system is handled in tests. These strategies were confirmed with the team.

---

## PostgreSQL — Real (Docker)

**Strategy:** Real database via the Docker `db` service (already in `compose.yaml`).

**Connection config for tests:**
```typescript
{
  type: 'postgres',
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USERNAME ?? 'streamtube',
  password: process.env.DB_PASSWORD ?? 'streamtube',
  database: process.env.DB_DATABASE ?? 'streamtube',
  synchronize: true, // auto-create tables in test setup
}
```

**Test isolation:**
- Use `dataSource.query('DELETE FROM "table_name"')` to clean tables between tests
- Do NOT use `repository.delete({})` — throws `Empty criteria(s) are not allowed`
- Alternative: `repository.clear()` (truncates the table)
- For complex foreign key chains, delete in reverse dependency order or use `TRUNCATE ... CASCADE`
- Use `beforeEach` for cleanup to ensure each test starts with a clean state

**Entity setup:**
- Use `synchronize: true` in test DataSource to auto-create tables from entities
- For integration tests, import only the entities needed by the test — not all entities
- For E2E tests, import `AppModule` which includes all entities via their domain modules

---

## Object Storage — Real MinIO (Docker)

**Strategy:** the real MinIO of the Compose (`minio` service, S3 API on port `9000`, internal endpoint `http://minio:9000`). Do **not** use a local filesystem adapter and do **not** mock the S3 client in integration/e2e tests: presigned URLs, multipart uploads, `ListParts`, `HeadObject` and range reads only behave correctly against a real S3 implementation (per `phase-03-videos/TD-15`). Unit tests (`*.spec.ts`) still mock `StorageService`.

**Isolation:**
- Integration tests use a dedicated bucket (`streamtube-storage-it`) and a random key prefix per run (e.g., `it-storage/<uuid>/`), never the dev bucket (`streamtube-videos`). E2e tests that do not need the `video-worker` container use `streamtube-videos-e2e`.
- `StorageService.onModuleInit()` creates the bucket if it does not exist — no manual setup.
- Clean up in `afterAll`: delete every object the suite wrote and abort every multipart upload it left open. Open multiparts do not show up in `ListObjects`; list them with `ListMultipartUploadsCommand`.
- Inside the container, `localhost:9000` is not MinIO. Sign URLs for `http://minio:9000` (`publicEndpoint` override in integration tests; `test/setup-e2e-env.ts` sets `STORAGE_PUBLIC_ENDPOINT=http://minio:9000` for e2e). SigV4 signs the `Host`, so a URL signed for one host fails on another.
- Every presigned part `PUT` must send exactly the signed `content_length`. S3 requires ≥ 5 MiB for every part except the last; e2e sets `VIDEO_PART_SIZE_BYTES=5242880` to get several parts from a small fixture.

**Setup pattern:**
```typescript
const MINIO_ENDPOINT = 'http://minio:9000';

module = await Test.createTestingModule({ imports: [StorageModule] })
  .overrideProvider(storageConfig.KEY)
  .useValue({
    internalEndpoint: MINIO_ENDPOINT,
    publicEndpoint: MINIO_ENDPOINT,
    region: process.env.STORAGE_REGION ?? 'us-east-1',
    accessKeyId: process.env.STORAGE_ACCESS_KEY!,
    secretAccessKey: process.env.STORAGE_SECRET_KEY!,
    bucket: 'streamtube-storage-it',
    internalUrlTtlSeconds: 21600,
    publicUrlTtlSeconds: 900,
  })
  .compile();
await module.init(); // creates the bucket if missing
```

**Exercising a presigned URL:** call it with `fetch` (e.g., `PUT` a part; `GET` with `Range: bytes=0-1023` and assert `206`). The API must never proxy the bytes — assert the URL origin is the storage, not the API.

**Video fixtures:** generate them at test time with `ffmpeg -f lavfi` into a temp dir (see `test/support/video-fixture.ts`) and delete the dir in `afterAll`. Never commit binary fixtures.

---

## Message Queue — BullMQ on Valkey (Docker)

**Strategy:** real BullMQ (`@nestjs/bullmq`) on the Compose `valkey` service (port `6379`, host `valkey`, never `localhost`) (per `phase-03-videos/TD-04`, `phase-03-videos/TD-15`). Unit tests mock the producer (`VideoProcessingQueue`) or the `Queue`.

**Isolation — exclusive `QUEUE_PREFIX` per suite:**
- Each integration suite overrides `queueConfig` with its own prefix: `streamtube-it-<suite>-${randomUUID()}`. Never use the dev prefix (`QUEUE_PREFIX=streamtube`): the `video-worker` container consumes it and would take the jobs.
- In `afterAll`, `obliterate({ force: true })` **every** queue the module registered (`video-processing` and `video-maintenance`), then `module.close()`. After the full suite, `docker compose exec valkey valkey-cli --scan --pattern 'streamtube-it-*'` must return nothing.
- Between tests: `queue.drain(true)` + `queue.clean(0, 0, 'active' | 'completed' | 'failed')`.
- Exception: the full-flow e2e (`test/videos-upload-flow.e2e-spec.ts`) uses the dev prefix on purpose, so the real `video-worker` container processes the job. It must **not** `obliterate` (that would delete dev jobs and the sweeper scheduler); it removes only its own jobs with `queue.remove(videoId)` (job id = video id), and fails fast when `getWorkersCount()` is 0.

**Setup pattern:**
```typescript
const TEST_QUEUE_CONFIG = {
  host: 'valkey',
  port: 6379,
  prefix: `streamtube-it-queue-${randomUUID()}`,
};

module = await Test.createTestingModule({
  imports: [QueueModule, VideoQueueModule],
})
  .overrideProvider(queueConfig.KEY)
  .useValue(TEST_QUEUE_CONFIG)
  .compile();
await module.init();
queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));

afterAll(async () => {
  await queue?.obliterate({ force: true });
  await module
    ?.get<Queue>(getQueueToken(VIDEO_MAINTENANCE_QUEUE))
    .obliterate({ force: true });
  await module?.close();
});
```

**Producer tests:** assert the job in the queue (`queue.getJob(videoId)`): name, data `{ videoId }`, `jobId`, `attempts`, `backoff`.

**Consumer tests without a running processor:** create `new Worker(name, null, { connection, prefix, autorun: false })` and pull jobs with `worker.getNextJob(token)`, so the test decides when a job becomes `active`. Close it with `worker.close(true)`.

**Consumers are registered only in `WorkerModule`** (per `phase-03-videos/TD-05`). Importing `VideosModule` or `AppModule` in a test never starts a consumer.

---

## Email — Mailpit (Real SMTP Capture)

**Strategy:** Mailpit — a local SMTP server that captures all emails for inspection via its API. No emails are actually delivered.

**Setup:**
- Add Mailpit to `compose.yaml`:
```yaml
mailpit:
  image: axllent/mailpit
  ports:
    - "1025:1025"   # SMTP
    - "8025:8025"   # Web UI / API
```

**NestJS configuration:**
```typescript
// In mail module or config
{
  transport: {
    host: process.env.SMTP_HOST ?? 'localhost',
    port: Number(process.env.SMTP_PORT ?? 1025),
  },
}
```

**Integration test:**
```typescript
describe('MailService (integration)', () => {
  beforeEach(async () => {
    // Clear all captured emails via Mailpit API
    await fetch('http://localhost:8025/api/v1/messages', { method: 'DELETE' });
  });

  it('should send confirmation email', async () => {
    await mailService.sendConfirmation('user@test.com', 'token-123');

    // Query Mailpit API for captured emails
    const response = await fetch('http://localhost:8025/api/v1/messages');
    const data = await response.json();

    expect(data.messages).toHaveLength(1);
    expect(data.messages[0].To[0].Address).toBe('user@test.com');
    expect(data.messages[0].Subject).toContain('confirm');
  });
});
```

**Key points:**
- Mailpit captures ALL emails — no mocking, no side effects
- Use Mailpit's REST API (`http://localhost:8025/api/v1/messages`) to inspect sent emails
- Clear captured emails in `beforeEach` to ensure test isolation
- Web UI at `http://localhost:8025` for manual debugging
- Tests the full SMTP transport path — if the SMTP config is wrong, the test fails
