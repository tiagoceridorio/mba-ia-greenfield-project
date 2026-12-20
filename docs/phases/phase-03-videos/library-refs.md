---
libs:
  bullmq:
    version: "not installed — pin latest stable at implementation"
    context7_id: "/websites/bullmq_io"
    fetched_at: "2026-12-20T16:05:35-03:00"
  "@nestjs/bullmq":
    version: "not installed — pick the release compatible with @nestjs/core ^11"
    context7_id: "/nestjs/docs.nestjs.com"
    fetched_at: "2026-12-20T16:05:35-03:00"
  "@aws-sdk/client-s3":
    version: "not installed — pin latest stable v3 at implementation"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-20T16:05:35-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "not installed — same v3 release line as @aws-sdk/client-s3"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-20T16:05:35-03:00"
  "@aws-sdk/lib-storage":
    version: "not installed — same v3 release line as @aws-sdk/client-s3"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-20T16:10:48-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-20T16:13:53-03:00"
---

# phase-03-videos — Library References

Distilled docs for libraries decided in this slice. Pulled via Context7. Re-fetch when the underlying TD changes (resolve refreshes this file when the lib set in `## Decisions Index` drifts from the cached set here).

> **Version note.** None of these packages is in `nestjs-project/package.json` yet (`@nestjs/core` is `^11.0.1`). Context7 served the current docs; `/nestjs/docs.nestjs.com` has no index pinned to v11, so the current docs were served instead. Pin exact versions when installing and re-check any API below that the build depends on.

## bullmq

**Source:** `/websites/bullmq_io` (Context7) — High reputation, benchmark 74.46. Maps to `phase-03-videos/TD-04` (A) and supports `TD-03` (sweeper) and `TD-08` (reliability).

### Retries with exponential backoff (TD-08)

Without `attempts` a failed job is not retried; without `backoff` it is retried immediately. Exponential backoff waits `2 ^ (attempts - 1) * delay` ms (delay 1000 → 1 s, 2 s, 4 s).

```typescript
await queue.add('process-video', { videoId }, {
  jobId: videoId,            // TD-08: dedup — one job per video
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
});
```

### Stopping retries for permanent failures (TD-07 / TD-08)

Throwing `UnrecoverableError` moves the job straight to the failed set, overriding `attempts`. Use it for the permanent *erro* cases of TD-07 (ffprobe cannot read the file; real size > 10GB) so they do not burn retries.

```typescript
import { Worker, UnrecoverableError } from 'bullmq';

const worker = new Worker('foo', async job => {
  throw new UnrecoverableError('Unrecoverable');
}, { connection });
```

### Job schedulers for the sweeper (TD-03)

`queue.upsertJobScheduler(id, repeatOpts, template)` creates/updates a repeatable job idempotently (safe to call on every boot). `every` (ms) or a cron `pattern` are supported; the template sets `name`, `data` and `opts`.

```typescript
await queue.upsertJobScheduler(
  'upload-sweeper',
  { every: 10 * 60 * 1000 },
  { name: 'sweep-abandoned-uploads', data: {}, opts: { removeOnFail: 1000 } },
);
```

### Connection

Queues and workers take `connection: { host, port }`. Per the project's Docker networking rule, `host` must be the Compose service name of the Valkey container (never `localhost`).

## @nestjs/bullmq

**Source:** `/nestjs/docs.nestjs.com` (Context7, `content/application/queues.md` and `content/tutorials/background-jobs.md`) — High reputation, benchmark 77.53. Maps to `phase-03-videos/TD-04` (A) and `TD-05` (A).

### Root config through ConfigService (inherits phase-01 config TDs)

```typescript
BullModule.forRootAsync({
  imports: [ConfigModule],
  useFactory: async (configService: ConfigService) => ({
    connection: {
      host: configService.get('QUEUE_HOST'),
      port: configService.get('QUEUE_PORT'),
    },
  }),
  inject: [ConfigService],
});
```

Note: the `redis: {...}` key in older examples belongs to `@nestjs/bull` (Bull v3); with `@nestjs/bullmq` the key is `connection`.

### Producer

```typescript
@Injectable()
export class AudioService {
  constructor(@InjectQueue('audio') private audioQueue: Queue) {}
}
```

The queue name must match the one passed to `BullModule.registerQueue({ name })`.

### Consumer

A consumer is a class decorated with `@Processor(queueName)` that extends `WorkerHost` (implements `process(job)`). Worker events are listened to with `@OnWorkerEvent(event)` inside the same class:

```typescript
@Processor('audio')
export class AudioConsumer extends WorkerHost {
  @OnWorkerEvent('active')
  onActive(job: Job) { /* ... */ }
}
```

### Worker entrypoint without HTTP (TD-05)

The worker process runs the same modules without an HTTP server through an application context, with shutdown hooks so SIGTERM from Compose closes the worker gracefully:

```typescript
const app = await NestFactory.createApplicationContext(WorkerModule);
app.enableShutdownHooks();
```

Register the `@Processor` provider only in the worker's module so the API process does not also consume jobs.

## @aws-sdk/client-s3

**Source:** `/aws/aws-sdk-js-v3` (Context7) — High reputation, benchmark 66.68. Maps to `phase-03-videos/TD-13` (A), used by `TD-01`, `TD-02`, `TD-03`, `TD-11`, `TD-12`, `TD-14`.

### Client against MinIO (TD-12)

A custom `endpoint` overrides the rule-based endpoint resolution; `forcePathStyle: true` puts the bucket in the URL path (required for MinIO). TD-12 A means **two** clients: one with the internal endpoint (`http://minio:9000`, Compose service name) for operations, one with the public endpoint used only for signing.

```typescript
const s3 = new S3Client({
  endpoint: 'http://minio:9000',
  forcePathStyle: true,
  region: 'us-east-1',
  credentials: { accessKeyId, secretAccessKey },
});
```

### Commands used in this phase

- Multipart (TD-01): `CreateMultipartUploadCommand`, `UploadPartCommand` (only presigned, never sent by the API), `CompleteMultipartUploadCommand`, `AbortMultipartUploadCommand`; `ListMultipartUploadsCommand` for the TD-03 sweeper.
- Post-completion check (TD-02): `HeadObjectCommand` (`Bucket`, `Key` required) → `ContentLength` is the real size checked against the 10GB cap.
- Bucket bootstrap (TD-14): `HeadBucketCommand` + `CreateBucketCommand`, idempotent on API boot.
- Thumbnail upload by the worker: `PutObjectCommand`.

## @aws-sdk/s3-request-presigner

**Source:** `/aws/aws-sdk-js-v3` (Context7, `packages/s3-request-presigner`) — High reputation. Maps to `phase-03-videos/TD-13` (A), used by `TD-01`, `TD-02`, `TD-11`.

### getSignedUrl

`getSignedUrl(client, command, { expiresIn, signableHeaders, signingDate })`. If `expiresIn` is not given it defaults to **900 s** (15 min). The presigned host is the endpoint of the client passed in, so sign with the public-endpoint client (TD-12).

### Signing extra headers (TD-02 fixed part size)

Non-`x-amz-*` headers are only enforced when listed in `signableHeaders`:

```typescript
const url = await getSignedUrl(s3Client, command, {
  signableHeaders: new Set(['content-type']),
  expiresIn: expiration,
});
```

TD-02 B relies on the same mechanism for `content-length` on `UploadPartCommand`. The research flagged that MinIO's enforcement of a signed `Content-Length` must be proven by an integration test before relying on it.

### Download and streaming URLs (TD-11)

`GetObjectCommand` accepts response overrides (`ResponseContentDisposition`, `ResponseContentType`, …) that only work on signed requests — exactly the presigned-URL case. Download uses `ResponseContentDisposition: 'attachment; filename="..."'`; streaming uses the same command without it, and MinIO answers `Range` with 206.

## @aws-sdk/lib-storage

**Source:** `/aws/aws-sdk-js-v3` (Context7, `lib/lib-storage`) — High reputation, benchmark 66.69. Maps to `phase-03-videos/TD-06` (A, Revision 2026-12-20): upload multipart da rendição faststart gravada no volume `video-scratch`. Mesma linha de release v3 de `@aws-sdk/client-s3`.

### Upload multipart a partir do arquivo local (TD-06 / TD-07)

`new Upload({ client, params: { Bucket, Key, Body, ContentType }, queueSize, partSize, leavePartsOnError })` e depois `await upload.done()`. `Body` aceita buffer, blob ou stream — aqui, `fs.createReadStream(<arquivo em /var/tmp/streamtube/<videoId>-<attemptsMade>/>)`. Use o client do **endpoint interno** (`http://minio:9000`, TD-12), não o de assinatura.

```typescript
import { Upload } from '@aws-sdk/lib-storage';

const upload = new Upload({
  client: s3, // S3Client interno (minio:9000, forcePathStyle)
  params: { Bucket, Key, Body: createReadStream(outputPath), ContentType: 'video/mp4' },
  queueSize: 4,                 // default 4: partes enviadas em paralelo
  partSize: 1024 * 1024 * 5,    // mínimo 5MB
  leavePartsOnError: false,     // default: em falha chama AbortMultipartUpload sozinho
});
await upload.done();
```

### Tamanho de parte e limite de 10.000 partes

- `MAX_PARTS = 10_000` (limite do S3). Sem `partSize`, o default é `max(5MB, ceil(totalBytes / 10_000))`, e `totalBytes` vem de `params.ContentLength ?? byteLength(Body)`.
- Um `ReadStream` tem tamanho desconhecido para a lib, então o default cai para 5MB. Para 10GB isso dá ~2.048 partes, dentro do limite. Passar `ContentLength` (o tamanho do arquivo via `fs.stat`) ou um `partSize` explícito deixa o cálculo determinístico.

### Falha, abort e retry (TD-08)

- Com `leavePartsOnError: false` (default), uma falha aborta o multipart e remove as partes já enviadas — o retry do job recomeça limpo, sem lixo no bucket.
- `upload.abort()` dispara o `AbortController` (o passado em `options.abortController` ou um interno) e `done()` rejeita com um `Error` de `name === 'AbortError'` (`'Upload aborted.'`). Útil para timeout do job; as partes em voo terminam sozinhas.
- O evento `httpUploadProgress` (`{ loaded, total }`) dispara no Node a cada parte concluída — serve para log de progresso, não é necessário para a fase.
