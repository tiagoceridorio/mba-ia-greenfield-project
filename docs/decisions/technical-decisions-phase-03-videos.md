---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-20
scope_description: "Backend side of Phase 03 — direct-to-storage upload of videos up to 10GB (presigned/multipart, file never touches the API), S3-compatible storage (MinIO) and a real queue + separate FFmpeg worker in Compose, draft→processing→ready/error lifecycle, duration/metadata/thumbnail extraction, unique short URL per video, Range (206) streaming and download, and the integration/e2e strategy against the real Compose infrastructure."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — primary subproject. Owns the new `VideosModule` (draft pre-registration, upload orchestration endpoints, status, unique slug, streaming/download endpoints), the storage and queue integration, the video worker entrypoint, the new Compose services (MinIO, queue broker, worker) and the integration/e2e suites. Covered by TD-01..TD-15.
- `next-frontend/` — **out of scope for this phase (explicit instruction of the challenge brief).** No Frontend TD in this document. The Cross-layer TDs (TD-01, TD-10, TD-11) fix the HTTP contract that the future upload screen and the Phase 05 player will consume; their frontend implementation is deferred and must not reopen these contracts.

> Cross-doc anchors (already decided — do NOT reopen):
> - **Config:** `@nestjs/config` + Joi validation + namespaced `registerAs` factories (`phase-01-configuracao-base/TD-01..TD-04`). New keys (storage, queue, upload limits) go through the same Joi schema and a new namespace each.
> - **Auth:** custom `@nestjs/jwt` guards with `Authorization: Bearer` (`phase-02-auth/TD-02`). Upload endpoints are authenticated; streaming/download must be reachable anonymously (project overview: "Usuários anônimos podem assistir livremente").
> - **Validation / errors / throttling:** class-validator DTOs (`phase-02-auth/TD-06`), domain exception filter with `{ statusCode, error, message }` envelope (`phase-02-auth/TD-07`), `@nestjs/throttler` (`phase-02-auth/TD-08`).
> - **OpenAPI:** `@nestjs/swagger` + exported `openapi.json` (`openapi-docs-nestjs/TD-01..TD-02`) — new endpoints are documented through the same chain.
> - **Strict BFF on the frontend:** `next-frontend-config-base/TD-03` forbids the browser from calling NestJS directly. It does **not** cover object storage: the C4 container diagram already defines `Frontend → Object Storage (Streams, HTTPS)`. Direct browser↔storage traffic in TD-01/TD-11 is therefore consistent with prior decisions; NestJS-bound calls still flow through the BFF.
> - **Persistence:** TypeORM 0.3 Data Mapper, UUID primary keys (`users`, `channels`), migrations under `src/database/migrations/`.

### Hard requirements from the challenge brief (treated as constraints, not options)

1. The video file never passes through the API — upload goes straight to storage via presigned URL / multipart.
2. S3-compatible storage (MinIO) declared in `compose.yaml`.
3. A real queue and a **separate** worker service declared in `compose.yaml`.
4. Processing with FFmpeg: duration, metadata, thumbnail.
5. Status lifecycle: rascunho → processando → pronto / erro.
6. Unique URL per video.
7. Streaming with HTTP Range (206) and download.
8. Integration/e2e tests against the real Compose infrastructure (no storage/queue mocks in those layers).

Options that violate any of these were excluded up front (e.g., `multer` upload through the API, tus via a `tusd` proxy, in-process `setImmediate` "queues", S3 mocks in integration tests).

---

## TD-01: Upload Protocol (direct-to-storage contract)

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** The bytes must go client → MinIO without touching NestJS, for files up to 10GB, and the project plan's "Pontos de Atenção" require resuming after a connection failure. The handshake (who creates the upload, who signs what, how the client reports completion) is a contract consumed by the future upload screen, hence Cross-layer. MinIO limits: 5 MiB–5 GiB per part, 10,000 parts max, 5 TiB single PUT; AWS S3 caps a single PUT at 5 GB.

**Options:**

### Option A: S3 multipart with per-part presigned URLs orchestrated by the API
- API endpoints: *initiate* (creates draft + `CreateMultipartUpload`, returns `uploadId`, part size, part count), *sign parts* (returns presigned `UploadPart` URLs, batchable), *complete* (`CompleteMultipartUpload` with the client's `{PartNumber, ETag}` list), *abort*. Client PUTs each part directly to MinIO.
- **Pros:** Satisfies 10GB on any S3 provider; resumable per part (client re-signs and retries only failed parts, `ListParts` recovers state); parallel parts; credentials never leave the API; API keeps full control (ownership, limits, expiry per URL).
- **Cons:** 4 endpoints + client chunking logic; browser must read the `ETag` response header (storage CORS must expose it); more API round-trips (mitigated by batch signing).

### Option B: Single presigned PUT URL
- API creates the draft and returns one presigned `PutObject` URL for the whole file.
- **Pros:** Simplest contract (1 endpoint + 1 PUT); trivial client.
- **Cons:** No resume — a failure at 9.5GB restarts from zero (violates "Pontos de Atenção"); exceeds the 5 GB AWS S3 single-PUT ceiling, so it only works on MinIO and blocks a future move to S3; one long-lived request held by the browser.

### Option C: Temporary scoped credentials (STS AssumeRole) + client-side SDK multipart
- API obtains short-lived credentials from MinIO STS restricted by a policy to `videos/<id>/*` and hands them to the client, which runs `@aws-sdk/lib-storage` `Upload` itself.
- **Pros:** Fewest API round-trips; SDK handles chunking/retries; resumable.
- **Cons:** Storage credentials reach the browser (even if scoped); requires MinIO identity/policy setup in Compose; ties the frontend to the AWS SDK; API loses per-part control and visibility.

**Recommendation:** **Option A** — the only option that meets 10GB + resumability on any S3-compatible backend while keeping credentials server-side; its extra endpoints are cheap in NestJS and the part-signing endpoint is where TD-02's size policy is enforced.

**Decision:** A (S3 multipart with per-part presigned URLs; the API coordinates init / sign-part / complete / abort)

**Revisions:**

- 2026-12-20 — Fixa o critério verificável de "sem impacto na performance" (AMB-1): a API nunca recebe nem bufferiza bytes do vídeo; o trabalho da API por upload é proporcional ao número de partes (init, assinatura de cada parte, complete/abort), não ao tamanho do arquivo; um teste e2e confere que o objeto chega ao storage sem passar pela API. _Rationale:_ a capability "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance" não tinha critério de aceite; o usuário escolheu este critério para torná-la testável.

---

## TD-02: Upload Size Limit & Integrity Enforcement

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Because bytes bypass the API (requirement 1), the API cannot count them. The 10GB cap and "is this really a video" must be enforced by signature constraints and/or post-upload verification. Depends on TD-01. The chosen policy becomes env keys (Joi schema + `.env.example` + compose) and part-size values the client must follow.

**Options:**

### Option A: Declared size + post-completion verification
- Client declares `size`/`mimeType` at initiate; API rejects > 10GB and computes part count. After *complete*, `HeadObject` checks the real size and the worker's `ffprobe` validates it is a decodable video (otherwise status → erro).
- **Pros:** Simple; works with any client; ffprobe check happens anyway in TD-06.
- **Cons:** A malicious client can upload larger parts than declared; the oversize object is detected only after it is stored (must be deleted).

### Option B: Fixed part size signed into each presigned URL + post-completion verification
- API fixes the part size (e.g., 64–128 MiB) and presigns each `UploadPart` with `ContentLength` as a signed header, so storage rejects any part with a different length; the number of signable parts is bounded by `ceil(declaredSize / partSize)`. Same `HeadObject` + ffprobe check afterwards.
- **Pros:** Storage itself refuses oversize data — the cap holds even against a hostile client; post-check remains as a defense in depth.
- **Cons:** Client must slice exactly at the API-dictated size (last part excepted); signed-header behavior must be validated against MinIO in an integration test.

### Option C: Presigned POST policy with `content-length-range`
- Use a POST policy whose conditions enforce min/max size.
- **Pros:** Size enforced by storage in one declarative policy.
- **Cons:** POST policies apply to single-request uploads only — incompatible with multipart (TD-01 A/C) and therefore with resumable 10GB uploads.

**Recommendation:** **Option B** — the cap is enforced by the storage signature, not by client honesty, at negligible extra cost; if MinIO's handling of the signed `Content-Length` proves unreliable in the integration test, A is the fallback with the same post-checks.

**Decision:** B (fixed part size signed into each presigned URL + post-completion check of the real object size and ffprobe)

**Revisions:**

- 2026-12-20 — Revisão do código, mantendo a Option B (não é supersede): o teto de 10GB passa a ser uma constante única (`VIDEO_MAX_SIZE_BYTES` em `src/videos/videos.constants.ts`) usada pelo DTO, pelo CHECK do banco, pela regra das 10000 partes e pelo worker. A variável de ambiente com o mesmo nome saiu da configuração. _Rationale:_ ela era lida e validada, mas não mudava o limite real (DTO e CHECK usavam o valor fixo), e o requisito é exatamente "até 10GB". As rotas de vídeo ganharam limite próprio de 600 requisições por 60 s por rota e cliente (`@Throttle` no `VideosController`): o limite global de 10/min da base bloqueava na 11ª assinatura de parte um upload de 10GB, que precisa de 160.

---

## TD-03: Upload Completion Trigger & Orphan Upload Cleanup

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** Something must move the video from *rascunho* to *processando* and enqueue the job once the object exists. Drafts created at initiate may be abandoned, leaving incomplete multipart uploads that consume storage. MinIO does **not** support the `AbortIncompleteMultipartUpload` lifecycle action, so cleanup cannot be delegated to a bucket rule. Depends on TD-01 and TD-04.

**Options:**

### Option A: Client-driven *complete* endpoint + scheduled sweeper
- The API's *complete* call runs `CompleteMultipartUpload`, flips status to *processando* and enqueues. A repeatable job (queue scheduler) aborts multipart uploads and deletes/marks drafts older than a TTL.
- **Pros:** Single, synchronous, testable path; no storage→API callback wiring; the sweeper reuses the queue from TD-04.
- **Cons:** If the client finishes uploading parts but never calls *complete*, the draft stays until the sweeper runs.

### Option B: MinIO bucket notification (`s3:ObjectCreated:CompleteMultipartUpload`) → webhook/queue
- MinIO publishes an event (webhook to the API or directly to Redis/AMQP) when the object is finalized; a consumer flips status and enqueues.
- **Pros:** Storage is the source of truth for "object exists"; decoupled from client behavior.
- **Cons:** The client still must call `CompleteMultipartUpload` (only the API holds credentials in TD-01 A), so the event duplicates information the API already has; extra MinIO notification config in Compose; harder to test deterministically; event payload format is MinIO-specific.

### Option C: Option A + notification as reconciliation
- Primary path as A; bucket notification only reconciles missed transitions.
- **Pros:** Most robust against partial failures.
- **Cons:** Two paths to the same transition → requires idempotency on both; highest complexity for an MVP.

**Recommendation:** **Option A** — with TD-01 A the API already executes the completion call, so it knows the exact moment the object exists; the sweeper is mandatory anyway because MinIO cannot abort stale multipart uploads by lifecycle rule.

**Decision:** A (client-driven *complete* endpoint + scheduled sweeper for abandoned uploads)

**Revisions:**

- 2026-12-20 — Revisão do código, mantendo a Option A (não é supersede): o *complete* e o cancelamento rodam numa transação com `SELECT … FOR UPDATE` na linha do vídeo (`lock_timeout` de 10 s → `409 UPLOAD_IN_PROGRESS`), e cada chamada ao storage feita sob o lock tem prazo de 30 s (`503 STORAGE_TIMEOUT`). Upload sumido do storage vira `409 UPLOAD_NOT_FOUND`, não 500. Se o upload sumiu mas o objeto existe (o *complete* anterior chegou ao storage e só a resposta se perdeu), o *complete* é recuperado. O cancelamento é idempotente: upload já expirado responde 204 e apaga o rascunho. _Rationale:_ dois *complete* simultâneos, ou *complete* × cancelamento × sweeper, faziam o segundo cair em `NoSuchUpload` e responder 500.

---

## TD-04: Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The C4 diagram leaves the Message Queue as "TBD". The challenge requires a real queue in Compose with a separate worker. The choice drives a new Compose service, env keys, NestJS integration and retry semantics (TD-08).

**Options:**

### Option A: BullMQ on Redis/Valkey (`@nestjs/bullmq`)
- Jobs stored in Redis (or Valkey); `@nestjs/bullmq` provides `BullModule.registerQueue` on the producer and `@Processor`/`WorkerHost` on the consumer.
- **Pros:** Official NestJS integration; built-in attempts + exponential backoff, `jobId` deduplication, repeatable/scheduled jobs (covers TD-03's sweeper), progress, events; Redis is the "most battle-tested" BullMQ backend per its docs.
- **Cons:** Adds a Redis/Valkey container; Redis 8 license (AGPLv3/RSAL/SSPL tri-license) may push toward Valkey — BullMQ supports both.

### Option B: RabbitMQ (`@nestjs/microservices` RMQ transport or `amqplib`)
- Classic AMQP broker; the worker consumes a durable queue with manual acks.
- **Pros:** Standard broker semantics, DLX for dead letters, management UI; language-agnostic consumers.
- **Cons:** Retries with backoff and scheduled jobs require DLX/TTL plumbing or plugins; NestJS RMQ transport is message-pattern oriented, not a job queue (no progress, dedup, repeatables); heavier container.

### Option C: Queue on the existing PostgreSQL (BullMQ PostgreSQL backend or `pg-boss`)
- Jobs persisted in Postgres tables; no new broker container.
- **Pros:** Zero new infra; enqueue can share the DB transaction that creates/updates the video (solves the dual-write of TD-08 natively).
- **Cons:** BullMQ docs call Redis "the default and most battle-tested" and report ~1.5–2× lower throughput on Postgres, with explicit migrations and no schema downgrade; the Postgres backend is not mentioned in the NestJS integration docs; puts queue load on the primary DB; weaker match for the challenge's "real queue in Compose" expectation.

**Recommendation:** **Option A (BullMQ + Redis/Valkey)** — best NestJS fit, and retries/dedup/repeatables cover TD-03 and TD-08 without custom plumbing; prefer a Valkey image to sidestep Redis 8 licensing questions (BullMQ supports it).

**Decision:** A (BullMQ on Valkey via `@nestjs/bullmq`; broker image `valkey/valkey:8-alpine`)
**Libraries:** bullmq, @nestjs/bullmq

---

## TD-05: Video Worker Topology (codebase & container)

**Scope:** Repo-wide

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The worker must be a separate Compose service with FFmpeg installed, sharing entities (`Video`), config namespaces and storage client with the API. The choice affects `compose.yaml`, Dockerfiles, `package.json` scripts, `nest-cli.json` and test layout.

**Options:**

### Option A: Same NestJS project, second entrypoint
- `src/worker.ts` boots `NestFactory.createApplicationContext(WorkerModule)` (no HTTP); a `video-worker` Compose service runs it from an image that adds `ffmpeg` to the existing Node base.
- **Pros:** Reuses entities, config, storage module and test helpers with zero packaging; one `package.json`; matches "separate worker" at the process/container level.
- **Cons:** Worker image carries API code (and vice versa); module boundaries must be kept clean so the worker does not boot HTTP-only providers.

### Option B: NestJS monorepo mode (`apps/api`, `apps/worker`, `libs/shared`)
- Convert `nestjs-project` with `nest-cli` monorepo support; shared code moves to libs.
- **Pros:** Explicit separation; independent build outputs.
- **Cons:** Large structural refactor of a working project (paths, jest config, migrations, openapi export) — mixes a refactoring into a feature phase (violates Scope Limits).

### Option C: Separate subproject (`video-worker/`) at the repo root
- Independent Node project with its own manifest and Compose file.
- **Pros:** Strongest isolation; could use another language.
- **Cons:** Duplicates entity/config/storage code or requires a shared package (monorepo tooling not yet decided); new subproject to maintain.

**Recommendation:** **Option A** — delivers a separate worker container now with no refactor and no duplication; the module boundary (`VideoProcessingModule` imported only by `WorkerModule`) keeps the split extractable later.

**Decision:** A (same NestJS project, dedicated worker entrypoint, own `video-worker` service in `compose.yaml`)

---

## TD-06: FFmpeg Integration Approach

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The worker must run `ffprobe` (duration, codecs, resolution, bitrate) and `ffmpeg` (thumbnail, and possibly TD-07 output). `fluent-ffmpeg`, the historical default wrapper, was **archived on 2025-05-22** and deprecated on npm; its README states it no longer works properly with recent FFmpeg versions. Input is a 10GB object in MinIO: reading strategy matters (stream vs local file vs presigned URL as input).

**Options:**

### Option A: Thin typed wrapper over `child_process.spawn` + system FFmpeg; presigned GET URL as input
- Small `FfmpegService` that spawns `ffprobe -print_format json -show_format -show_streams` and `ffmpeg` with explicit args; FFmpeg reads the object over HTTP via a short-lived presigned URL (Range-aware, no full local copy); FFmpeg from the image's package manager.
- **Pros:** No unmaintained dependency; JSON output of ffprobe is stable and easy to type; seeking for the thumbnail fetches only needed byte ranges; unit-testable by mocking `spawn`.
- **Cons:** Own code for arg building, timeouts, stderr capture and exit-code handling.

### Option B: `fluent-ffmpeg` (pinned 2.1.3)
- Fluent builder API used by most tutorials.
- **Pros:** Familiar API; less glue code.
- **Cons:** Archived and deprecated; maintainer reports incompatibility with recent FFmpeg; unfixed issues — unacceptable for a new dependency.

### Option C: Option A's wrapper but with the object downloaded to a local temp volume first
- Worker streams the object to a scratch volume, then runs ffprobe/ffmpeg on the local file.
- **Pros:** Fastest random access for heavy operations (transcode); no dependency on FFmpeg's HTTP client behavior.
- **Cons:** Requires up to 10GB+ scratch disk per concurrent job and cleanup; a full download even when only metadata + one frame are needed.

**Recommendation:** **Option A** — avoids an archived dependency and, for metadata + thumbnail, reads only the byte ranges FFmpeg needs; switch to C only for steps that must read the whole file (depends on TD-07).

**Decision:** A (thin typed wrapper over `child_process.spawn`; `ffmpeg`/`ffprobe` installed in the image)
**Libraries:** @aws-sdk/lib-storage

**Revisions:**

- 2026-12-20 — Fecha a estratégia de I/O dos passos que leem o arquivo inteiro (MD-1), mantendo a Option A (não é supersede): (i) `ffprobe` e a extração da thumbnail leem o objeto direto pela URL pré-assinada GET, por Range, sem baixar o arquivo; (ii) o remux faststart do TD-07 lê a entrada pela URL pré-assinada e grava a saída num arquivo local, no volume nomeado `video-scratch`, exclusivo do worker e montado em `/var/tmp/streamtube` no serviço `video-worker` do `compose.yaml` (`+faststart` exige saída buscável, não aceita pipe); (iii) cada job usa a pasta `<videoId>-<attemptsMade>` dentro do volume e a apaga num `finally`, com sucesso ou falha, e no boot o worker apaga as pastas que sobraram (idempotência do TD-08 em retry); (iv) a concorrência do worker de processamento é 1, então o pior caso de scratch é ~10GB; (v) a rendição sobe para o storage em multipart com `Upload` de `@aws-sdk/lib-storage`. _Rationale:_ a Recommendation deixava a estratégia de arquivo inteiro condicionada ao TD-07; com o TD-07 decidido como remux, o usuário fixou o I/O (entrada por URL pré-assinada, só a saída em disco local), o lugar do scratch e a limpeza.
- 2026-12-20 — Revisão do código, ajustando o item (iii) da revisão anterior (não é supersede): a pasta de cada execução passa de `<videoId>-<attemptsMade>` para `<videoId>-<processing_token>`, e o `create()` não apaga mais uma pasta existente (colisão falha com `EEXIST`). _Rationale:_ com entrega at-least-once do BullMQ, duas execuções do mesmo vídeo e da mesma tentativa podiam apagar a pasta uma da outra; o token é único por execução (TD-08).

---

## TD-07: Processing Output Policy (serve original vs remux vs transcode)

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Range streaming works only if the browser can decode the file and, for MP4, the `moov` atom is near the start (`faststart`); otherwise playback stalls until much of the file is fetched. Uploaded files may be MOV/MKV/HEVC. Whatever is decided defines which object TD-11 serves and what "download" returns. Processing 10GB must not block other jobs.

**Options:**

### Option A: Serve the original as uploaded
- Worker only extracts metadata and thumbnail; streaming/download use the original object.
- **Pros:** Cheapest; fastest time-to-ready; download returns exactly what the user uploaded.
- **Cons:** Non-faststart MP4s and non-browser codecs stream badly or not at all; "streaming without full download" is not guaranteed.

### Option B: Validate + remux to faststart MP4 when codecs are browser-compatible; reject otherwise
- ffprobe checks codecs (H.264/AAC, VP9/Opus, AV1…); compatible inputs are remuxed with `-c copy -movflags +faststart` (I/O-bound, no re-encode); incompatible → status *erro* with a reason. Original kept for download (or replaced — sub-choice).
- **Pros:** Guarantees progressive streaming for accepted files at low CPU cost; clear, testable acceptance rule.
- **Cons:** Rejects some valid uploads (e.g., HEVC from phones); remux still reads/writes the whole file (needs scratch space — TD-06 C for this step).

### Option C: Always transcode to H.264/AAC MP4 faststart
- Re-encode every upload to a normalized rendition.
- **Pros:** Every accepted upload plays everywhere.
- **Cons:** CPU-heavy (a 10GB upload can take a long time on a dev machine), long *processando* periods, slow e2e tests, doubled storage.

### Option D: HLS/DASH adaptive packaging
- Segment into an HLS ladder.
- **Pros:** Industry standard for large-scale streaming; adaptive bitrate.
- **Cons:** Contradicts requirement 7's single-file Range/206 model; needs a player lib (Phase 05) and much heavier processing — out of proportion for this phase.

**Recommendation:** **Option B** — guarantees the Range-streaming requirement for accepted files without transcoding cost; keeping the original for download preserves fidelity. Option C can be added later as a fallback rendition for rejected codecs.

**Decision:** B, com parâmetro — codec compatível com o navegador → remux faststart (`-c copy -movflags +faststart`) gera a rendição de streaming e o original é mantido para download; codec incompatível **não** vira *erro*: o vídeo fica *pronto* servindo o original, com `playback_compatible=false`. Status *erro* só quando o ffprobe não consegue ler o arquivo ou quando o tamanho real excede 10GB.

**Revisions:**

- 2026-12-20 — Enumera os metadados obrigatórios do processamento (AMB-3): `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec` (nullable), `container_format`, `bitrate`, `size_bytes`, `mime_type`, `playback_compatible`. Eles definem as colunas da entidade de vídeo e o contrato de saída do job do worker. _Rationale:_ a capability "extração de duração e metadados" não dizia quais campos persistir; o usuário fixou a lista.

---

## TD-08: Processing Job Reliability (enqueue consistency, retries, transition to *erro*)

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** Updating the video to *processando* (Postgres) and enqueueing (Redis) are two writes to different systems — a crash between them leaves a video stuck. Jobs may be retried or delivered twice. Requirement 5 needs a deterministic transition to *erro*. Depends on TD-04 (and TD-03's sweeper).

**Options:**

### Option A: Enqueue after commit + queue-native retries + idempotent worker + reconciliation sweep
- Commit status first, then `queue.add` with `jobId = videoId` (dedup), `attempts` + exponential backoff; worker is idempotent (overwrites metadata/thumbnail by deterministic keys); on final failure the worker sets *erro*; the TD-03 sweeper re-enqueues videos stuck in *processando* without an active job.
- **Pros:** Uses BullMQ features directly; no extra table; failures converge via the sweeper.
- **Cons:** A brief inconsistency window between commit and enqueue (closed by the sweeper, not prevented).

### Option B: Transactional outbox
- The status update and an `outbox` row are written in the same DB transaction; a relay publishes outbox rows to the queue.
- **Pros:** No lost enqueue by construction; classic pattern.
- **Cons:** Extra table + relay process/loop; more moving parts and tests than the problem size justifies.

### Option C: No retries — fail fast to *erro*, user retriggers
- Single attempt; any failure marks *erro*; a future endpoint lets the owner reprocess.
- **Pros:** Simplest semantics.
- **Cons:** Transient failures (MinIO restart, worker redeploy) become user-visible errors; still has the dual-write gap.

**Recommendation:** **Option A** — with `jobId = videoId` and an idempotent worker, duplicates are harmless and the sweeper already required by TD-03 closes the dual-write gap; outbox (B) is the upgrade path if lost enqueues show up in practice. (If TD-04 picks a Postgres-backed queue, the gap disappears by sharing the transaction.)

**Decision:** A (enqueue after commit, `jobId=videoId`, retries with exponential backoff, idempotent worker; the TD-03 sweeper re-enqueues stuck videos)

**Revisions:**

- 2026-12-20 — Revisão do código, mantendo a Option A (não é supersede): o worker deixa de ser idempotente só por chave determinística e passa a ter **posse da execução**. Cada execução reivindica o vídeo com `UPDATE … SET processing_token = <uuid>, processing_started_at = now() WHERE status = 'processando' RETURNING` (coluna nova pela migration `AddVideoProcessingToken`), e só o dono do token marca `pronto` ou `erro`. O prazo do job (2 h) cobre todo o processamento: o `AbortSignal` vai a todas as chamadas do storage, o consumer faz `Promise.race` com o prazo, e o `UPDATE` para `pronto` exige `processing_started_at + prazo > clock_timestamp()`, decidido pelo relógio do banco. _Rationale:_ BullMQ é at-least-once (lock perdido, job *stalled*, dois workers), e o timer só abortava parte das chamadas; um vídeo podia ficar `pronto` depois do prazo ou ser finalizado por duas execuções.
- 2026-12-21 — Auditoria de resiliência, mantendo a Option A (não é supersede): três ajustes para quedas passageiras. (i) O sweeper, além do caminho por prazo, enfileira o vídeo em `processando` há mais de 2 min (`VIDEO_MISSING_JOB_GRACE_MS`) que **não tem job nenhum** na fila (`VideoProcessingQueue.enqueueIfMissing`, `jobId = videoId`, sem duplicar); job existente em qualquer estado não é tocado e `processing_started_at` não muda nesse caminho. O `complete` espera o `queue.add` por no máximo 3 s (`VIDEO_ENQUEUE_TIMEOUT_MS`) e responde com o vídeo em `processando`. (ii) Erro de infraestrutura passageiro (Postgres ou storage inalcançável: `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, "Connection terminated", SQLSTATE classe `08`, `57P01`–`57P03`) não gasta tentativa: o consumer faz `job.moveToDelayed(agora + 15 s, token)` (na 5.81.6, com `skipAttempt: true`) e lança `DelayedError` (sem evento `failed`, sem `onFailed`); o token reivindicado nessa entrega é descartado, e a próxima reivindica outro. Prazo e posse seguem como na revisão anterior: estouro de prazo nunca é adiado, e cada entrega tem o seu prazo a partir do próprio claim. (iii) Se `Worker.run()` rejeitar, o consumer o chama de novo a cada 5 s enquanto o worker não estiver fechando; `nestjs-api` e `video-worker` ganharam `restart: unless-stopped` no Compose. _Rationale:_ com o Valkey fora no `complete`, o vídeo ficava ~2h15 parado (o sweeper só agia depois do prazo de 2 h) e a requisição podia ficar presa minutos na fila offline do ioredis; uma queda de ~1 min do Postgres esgotava as 3 tentativas (backoff de 10 s) e marcava `erro`/`RETRIES_EXHAUSTED` sem nada de errado com o vídeo; e um `run()` rejeitado deixava o processo vivo sem consumir. Consequência aceita: enquanto o Postgres ou o storage não voltam, o job é adiado sem limite de vezes (um a cada 15 s, com log), e um endereço errado na configuração aparece como esse laço, não como `erro`.
- 2026-12-21 — Revisão do código da auditoria de resiliência, ajustando o item (ii) da revisão anterior (não é supersede): o adiamento sem gastar tentativa só vale enquanto o job tem menos que `VIDEO_PROCESSING_TIMEOUT_MS` desde a criação (`job.timestamp`); depois disso o erro passageiro segue o caminho comum das tentativas e termina em `erro`/`RETRIES_EXHAUSTED`. _Rationale:_ cada claim renova `processing_started_at`, então sem esse teto uma queda intermitente ou um host que nunca resolve (`ENOTFOUND` por configuração errada) deixaria o vídeo em `processando` para sempre, sem o sweeper nunca o considerar vencido.

---

## TD-09: Video Status Model

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

**Context:** The challenge requires rascunho → processando → pronto / erro. Phase 04 adds a *publication* flow ("Fluxo de rascunho → publicação") and visibility (public/unlisted), and Phase 04's panel shows "status". Whether "rascunho" means *upload not finished* or *not published* must be settled now, because the column introduced here is what Phase 04 extends.

**Options:**

### Option A: Single processing-lifecycle enum now; publication orthogonal later
- `status ∈ {draft, processing, ready, error}` (API labels rascunho/processando/pronto/erro) describes the file lifecycle only; Phase 04 adds separate `published_at`/`visibility` fields.
- **Pros:** Literal match with the requirement; each column answers one question; no Phase 04 assumptions baked in.
- **Cons:** "draft" will coexist with Phase 04's notion of "unpublished" — naming must be clarified in Phase 04 (e.g., UI shows "processando/pronto" vs "não publicado").

### Option B: Single enum that will absorb publication
- Same four values now; Phase 04 appends `published` to the same enum (draft → processing → ready → published, error).
- **Pros:** One status field in the panel.
- **Cons:** Conflates two independent axes (a published video cannot be "reprocessing"; unlisted vs public must live elsewhere anyway); harder transitions later.

### Option C: Two status columns now (`upload_status`, `processing_status`)
- Split upload progress (pending/uploading/uploaded) from processing (queued/processing/ready/error).
- **Pros:** Finer observability of where a video is stuck.
- **Cons:** Diverges from the literal 4-state requirement; more states to test; Phase 04 would still add a third axis.

**Recommendation:** **Option A** — satisfies the requirement literally and keeps publication as an orthogonal concern for Phase 04, avoiding a combinatorial single enum.

**Decision:** A (single enum rascunho / processando / pronto / erro; publication is left to Phase 04)

---

## TD-10: Unique Video URL Identifier

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** "Pontos de Atenção" asks for a *short* and unique URL that never conflicts. The identifier appears in API routes (`/videos/:id`), in the future watch page route (Phase 05) and in shared links, so it is a cross-layer contract. Unlisted videos (Phase 04/05) rely on the identifier being unguessable.

**Options:**

### Option A: Expose the UUID primary key
- Use the existing UUID PK convention in URLs.
- **Pros:** Zero extra column or generator; global uniqueness by construction; unguessable.
- **Cons:** 36-char URLs — not "short"; leaks the internal PK into public URLs.

### Option B: Random short slug (e.g., 11-char base64url via `crypto.randomBytes`/nanoid) in a UNIQUE column, UUID stays internal
- Generate at draft creation; DB unique constraint is the final arbiter; retry on the (astronomically rare) collision.
- **Pros:** Short, YouTube-like, unguessable (~66 bits), decoupled from the PK; uniqueness guaranteed by the DB constraint.
- **Cons:** One more column + index; collision retry path must be tested.

### Option C: Encoded sequential ID (Sqids/Hashids over a bigint sequence)
- Short string derived from a sequence number.
- **Pros:** Shortest URLs; collision-free by construction.
- **Cons:** Reversible/enumerable by design — breaks unlisted-video privacy; adds a sequence alongside UUID PKs.

**Recommendation:** **Option B** — the only option that is short *and* unguessable, which unlisted videos in Phase 04/05 depend on; the UNIQUE constraint turns "never conflicts" into a database guarantee.

**Decision:** B (random short 11-char URL-safe code in a UNIQUE column, UUID stays internal; retry on unique violation `23505`)

---

## TD-11: Media Delivery — Streaming (Range/206), Download and Thumbnails

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário", "Serviço de armazenamento de arquivos (vídeos e thumbnails)"

**Context:** Requirement 7 demands Range requests answered with 206 and a download. Anonymous users can watch, but unlisted/unpublished visibility (Phase 04/05) will need access control, so the bucket should not be world-readable by default. The URL shape returned to clients (API route vs storage URL) is the contract the Phase 05 player consumes. Depends on TD-07 (which object is served) and TD-12 (which hostname is signed).

**Options:**

### Option A: API proxies bytes with Range support
- `GET /videos/:slug/stream` forwards the `Range` header to `GetObject` and pipes the 206 response; download adds `Content-Disposition: attachment`.
- **Pros:** Single origin; full access control per request; Range behavior fully owned and testable by e2e via supertest.
- **Cons:** Every streamed byte passes through Node — contradicts the spirit of requirement 1 and the "sem impacto na performance" goal; API becomes bandwidth-bound.

### Option B: API authorizes and issues short-lived presigned GET URLs (302 redirect or JSON); storage serves Range/206
- `GET /videos/:slug/stream` and `/download` check visibility/status and redirect to a presigned URL (download presigned with `ResponseContentDisposition=attachment`); thumbnails use the same mechanism (longer TTL). Bucket stays private.
- **Pros:** Bytes flow storage → client; MinIO answers Range with 206 natively; access control preserved at URL issuance; same pattern for video, download and thumbnail.
- **Cons:** URLs expire (player must refetch on long sessions → TTL policy); e2e must follow the redirect to MinIO to assert 206; depends on TD-12 for a browser-reachable signed host.

### Option C: Public-read bucket/prefix for ready videos, addressed by unguessable keys
- Objects readable anonymously; API returns a stable storage URL.
- **Pros:** Simplest delivery; cacheable stable URLs; Range/206 native.
- **Cons:** No revocation — anyone with the URL keeps access even after a video is made private/deleted; visibility rules of Phase 04/05 cannot be enforced by storage.

**Recommendation:** **Option B** — Range/206 is served by the storage that already implements it, the API keeps authorization, and the bucket stays private for Phase 04/05 visibility rules; A is kept only as a mental model for what the e2e asserts.

**Decision:** B (API authorizes and responds with a redirect to a short-lived presigned GET URL; MinIO serves Range/206; bucket stays private)

**Revisions:**

- 2026-12-20 — Fixa a política de acesso à mídia nesta fase (AMB-2): streaming, download e thumbnail exigem autenticação e só o dono do canal acessa; qualquer outro usuário recebe 404 (não 403, para não revelar a existência do vídeo). A Fase 04 abre o acesso para vídeos públicos/não listados conforme a visibilidade. Isto sobrepõe, para a Fase 03, a âncora "streaming/download must be reachable anonymously" do topo deste documento. _Rationale:_ o vídeo nasce como rascunho e publicação/visibilidade pertencem à Fase 04; o usuário escolheu a opção (a) do AMB-2.

---

## TD-12: Storage Endpoint Topology (internal vs public host for presigned URLs)

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Per the project's Docker networking rule, the API and worker must reach MinIO via the Compose service name (`http://minio:9000`). Presigned URLs, however, are opened by the browser (TD-01, TD-11), which cannot resolve `minio`. SigV4 signs the `Host` header, so a URL signed for `minio:9000` cannot be rewritten to `localhost:9000` afterwards. This is a cross-component contract (env keys in Joi schema + `.env.example` + `compose.yaml` + storage module) and also governs the MinIO CORS settings (`ETag` exposure for TD-01).

**Options:**

### Option A: Two endpoints — internal for operations, public for signing
- `STORAGE_ENDPOINT=http://minio:9000` for SDK calls; `STORAGE_PUBLIC_ENDPOINT=http://localhost:9000` used by a dedicated signer client (presigning is offline — it never connects to that host).
- **Pros:** Respects the Docker networking rule; works unchanged in production (public endpoint = CDN/S3 domain); no host tweaks.
- **Cons:** Two client instances; the worker's FFmpeg presigned input (TD-06 A) must be signed with the *internal* endpoint — needs care so the two are not mixed up.

### Option B: Single hostname resolvable from both sides
- Sign with `minio:9000` and require developers to map `minio` to `127.0.0.1` in `/etc/hosts` (or use `host.docker.internal` from containers).
- **Pros:** One client, one endpoint.
- **Cons:** Manual host-machine setup (breaks "clone + compose up"); `host.docker.internal` contradicts the service-name rule and behaves differently across OSes.

### Option C: Reverse proxy in Compose exposing storage on a fixed public host
- Add nginx/Caddy that forwards `storage.localhost` → `minio:9000`, preserving `Host`; both containers and browser use the proxy host.
- **Pros:** One canonical URL; mirrors a production edge.
- **Cons:** Extra container and config to maintain; containers would route through the proxy instead of the service directly.

**Recommendation:** **Option A** — the only option that needs no host-machine changes and follows the service-name rule verbatim; it also maps 1:1 to production (internal VPC endpoint vs public domain).

**Decision:** A (internal endpoint `minio:9000` for operations + public endpoint used only for signing)

**Revisions:**

- 2026-12-20 — Separa os dois presigners do `StorageService` (IC-1), mantendo a Option A (não é supersede): (i) o presigner **interno** assina com o endpoint interno `http://minio:9000` e só o worker o usa, para `ffprobe`, thumbnail e remux faststart (revisão de 2026-12-20 do TD-06); o TTL dessas URLs é de 6 horas, o bastante para o remux de um arquivo de 10GB, e o timeout do job de processamento é menor que esse TTL; (ii) o presigner **público** assina com o endpoint público e gera as URLs entregues ao cliente (upload de partes, streaming, download e thumbnail), com os TTLs curtos do TD-11; (iii) como a assinatura SigV4 inclui o host, cada URL só vale no endpoint com que foi assinada, e uma URL interna nunca é entregue ao cliente nem uma pública usada pelo worker. _Rationale:_ ao pé da letra, "public endpoint used only for signing" fazia o FFmpeg do container `video-worker` receber um host que não alcança o MinIO pela rede do Compose; o usuário escolheu a opção (a) do IC-1.

---

## TD-13: S3 Client Library

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** API and worker need multipart orchestration, presigning (`UploadPart`, `GetObject` with response overrides), `HeadObject`, `ListParts`, `AbortMultipartUpload` and streaming reads against MinIO, while keeping the door open to AWS S3.

**Options:**

### Option A: AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`)
- Modular official SDK; `endpoint` + `forcePathStyle: true` target MinIO; `getSignedUrl(client, new UploadPartCommand(...))` presigns any command (default expiry 900 s).
- **Pros:** Provider-neutral (MinIO today, S3/R2 tomorrow — reinforced by MinIO community's maintenance status, see TD-14); first-class TypeScript; presigns any command, including signed headers needed by TD-02 B.
- **Cons:** Verbose command objects; larger dependency tree.

### Option B: `minio` JS client
- MinIO's own SDK with a compact API (`presignedUrl`, `fPutObject`…).
- **Pros:** Concise API; MinIO-specific helpers.
- **Cons:** Vendor-specific; per-part presigning of multipart uploads is not its primary use case; MinIO's own community products are in maintenance mode, adding long-term risk.

**Recommendation:** **Option A** — provider-neutral and able to presign every command the TD-01/TD-02 protocol needs; the verbosity is contained in a single `StorageService`.

**Decision:** A (AWS SDK v3)
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-14: MinIO Container Image Source

**Scope:** Repo-wide

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The challenge mandates MinIO in `compose.yaml`, but MinIO stopped publishing community images on 2025-10-23, moved the community edition to maintenance mode (2025-12-03), archived the repo (2026) and, per multiple sources, `minio/minio` and `minio/mc` images stopped being pullable from Docker Hub in September 2026 (quay.io no longer allows anonymous pulls). A plain `image: minio/minio` will likely fail on a fresh machine. Affects `compose.yaml`, bucket bootstrap (no `mc` image) and CI.

**Options:**

### Option A: Chainguard free image (`cgr.dev/chainguard/minio`, `cgr.dev/chainguard/minio-client`)
- Free tier, no account required, rebuilt ~daily with fixes.
- **Pros:** Pullable today; maintained/patched; drop-in MinIO server; `minio-client` covers bucket bootstrap.
- **Cons:** Free tier exposes only `latest` (no version pinning → reproducibility risk); third-party distribution; image may differ from upstream defaults (user, entrypoint).

### Option B: Build MinIO from source in the repo (pinned release tag)
- Dockerfile builds the last community release (e.g., `RELEASE.2025-xx`) from source.
- **Pros:** Fully pinned and reproducible; no third-party registry.
- **Cons:** Go build in the dev loop/CI; inherits unpatched community advisories published in 2026; maintenance burden.

### Option C: Community fork image (e.g., `coollabsio/minio`, Pigsty's patched builds)
- Use a community-maintained rebuild.
- **Pros:** Pinnable tags; MinIO-compatible.
- **Cons:** Small-maintainer trust and continuity risk; patch cadence unknown.

**Recommendation:** **Option A** — the only option that is pullable, maintained and free without build burden; mitigate the `latest`-only tag by pinning the image **digest** in `compose.yaml` and bootstrapping buckets with the matching `minio-client` image (or the API's own idempotent `CreateBucket` on boot). Note: the S3-neutral client (TD-13 A) keeps a future swap to SeaweedFS/Garage/RustFS cheap if the challenge constraint is relaxed.

**Decision:** A (`cgr.dev/chainguard/minio` pinned by digest; bucket created idempotently by the API on boot — `minio/minio:latest` confirmed not reachable in the registry)

---

## TD-15: Test Strategy Against the Real Compose Infrastructure

**Scope:** Backend

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo", "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Requirement 8 forbids mocking storage/queue in integration/e2e tests. The existing convention (`nestjs-project/CLAUDE.md`) is `*.integration-spec.ts` next to source and `*.e2e-spec.ts` in `test/`, all against Compose services, `--runInBand`, tables cleaned via `cleanAllTables`. New questions: how the e2e observes asynchronous processing, where test video fixtures come from, and how MinIO/Redis state is isolated between suites.

**Options:**

### Option A: Full-flow e2e against the running `video-worker` container + polling
- e2e: register/login → initiate → PUT parts to presigned URLs (real MinIO) → complete → poll `GET /videos/:slug` until `ready`/`error` (bounded timeout) → assert metadata, thumbnail object, Range 206 and download headers. Fixture: tiny video generated with `ffmpeg -f lavfi testsrc` (or a committed few-KB MP4). Isolation: per-suite bucket prefix / queue prefix, cleaned in `afterAll`.
- **Pros:** Exercises exactly what runs in Compose (separate container, real queue hop); highest confidence for the challenge's acceptance criteria.
- **Cons:** Requires the worker container to be up during e2e and to use the test DB; polling adds seconds and potential flakiness (mitigated by small fixtures and generous timeouts).

### Option B: e2e up to *processando* + worker processor tested in-process (integration)
- e2e stops at "job enqueued, status processando"; a separate `*.integration-spec.ts` boots `WorkerModule` in the Jest process against real Redis/MinIO/Postgres/FFmpeg and asserts the result.
- **Pros:** Deterministic, no cross-container timing; each layer is tested where it is cheapest.
- **Cons:** No single test proves the API→queue→worker-container hop; Jest container needs FFmpeg installed too.

### Option C: A + B
- In-process integration for the processor (fast feedback, edge cases such as corrupt files → *erro*) plus one or two full-flow e2e happy/sad paths against the worker container.
- **Pros:** Pyramid-aligned: most cases in integration, the cross-container path proven end-to-end; satisfies requirement 8 at both layers.
- **Cons:** Highest setup (FFmpeg in both images, worker service pointed at the test DB, prefix isolation).

**Recommendation:** **Option C** — matches the project's pyramid principle and the challenge's "against real Compose infra" requirement; the incremental cost (FFmpeg in the API dev image, which TD-05 A already makes trivial) is small.

**Decision:** C (jest integration against the Compose MinIO/Valkey/Postgres + full-flow e2e with the worker container)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Cross-layer | Upload protocol (direct-to-storage contract) | A — S3 multipart with per-part presigned URLs orchestrated by the API | A |
| TD-02 | Backend | Upload size limit & integrity enforcement | B — fixed part size signed into each URL + post-completion HeadObject/ffprobe | B |
| TD-03 | Backend | Upload completion trigger & orphan cleanup | A — client-driven *complete* endpoint + scheduled sweeper | A |
| TD-04 | Backend | Queue technology | A — BullMQ on Redis/Valkey (`@nestjs/bullmq`) | A (Valkey) |
| TD-05 | Repo-wide | Video worker topology | A — same NestJS project, second entrypoint, separate Compose service | A |
| TD-06 | Backend | FFmpeg integration approach | A — thin `spawn` wrapper + system FFmpeg, presigned URL as input | A |
| TD-07 | Backend | Processing output policy | B — validate + remux to faststart MP4; reject incompatible codecs | B (incompatible codec → *pronto* with original, `playback_compatible=false`) |
| TD-08 | Backend | Job reliability (enqueue, retries, *erro*) | A — enqueue after commit, `jobId=videoId`, backoff, idempotent worker, sweeper | A |
| TD-09 | Backend | Video status model | A — single 4-state processing enum; publication orthogonal in Phase 04 | A |
| TD-10 | Cross-layer | Unique video URL identifier | B — random 11-char base64url slug with UNIQUE constraint | B |
| TD-11 | Cross-layer | Media delivery (Range/206, download, thumbnails) | B — API authorizes, presigned GET from private bucket | B (owner-only in Phase 03) |
| TD-12 | Backend | Storage endpoint topology for presigned URLs | A — internal endpoint for ops + public endpoint for signing | A |
| TD-13 | Backend | S3 client library | A — AWS SDK v3 | A |
| TD-14 | Repo-wide | MinIO container image source | A — Chainguard free image pinned by digest | A |
| TD-15 | Backend | Test strategy against real Compose infra | C — in-process processor integration + full-flow e2e via worker container | C |

Dependencies: TD-02, TD-03 → TD-01; TD-03, TD-08 → TD-04; TD-06 ↔ TD-07; TD-11 → TD-07, TD-12; TD-14 constrains TD-13; TD-15 → TD-05.

---

## Notes

- **Non-interactive run.** This research ran without a human available. Where the skill required asking, the most conservative option was taken:
  - **Slug / slicing:** no existing `phase-03` doc → slug `phase-03-videos` (matches branch `feature/phase-03-videos`). `covers_capabilities` is omitted (monolithic semantics) because all nine Phase 03 bullets are backend-deliverable; a future `phase-03-videos-frontend` slice for the upload screen can be added as a sibling without colliding.
  - **Subprojects:** resolved from the brief — `nestjs-project/` (backend) in scope, `next-frontend/` out of scope; cross-layer contracts are still decided here once (not split).
  - **All TDs left as `Decision: _[pending]_`**, per the skill and the brief.
- **Dropped as implementation details (d)+(a) test):** bucket/object key layout, `ensureBucket`-on-boot vs init container, Postgres enum vs varchar+CHECK for status, BullMQ concurrency value, thumbnail frame timestamp (e.g., ~10% of duration), presigned URL TTL values, Compose healthchecks for MinIO/Redis. These are resolved at implementation time via `nestjs-best-practices` / `typeorm` skills and Compose conventions.
- **Facts verified during research:** MinIO S3 limits (5 MiB–5 GiB parts, 10,000 parts, 5 TiB single PUT) and lack of `AbortIncompleteMultipartUpload` lifecycle support (Context7 `/minio/docs`); BullMQ retries/backoff, NestJS `WorkerHost`, Valkey support and PostgreSQL backend caveats (Context7 `/websites/bullmq_io`, docs.bullmq.io/guide/postgresql); AWS SDK v3 `getSignedUrl` default 900 s and custom `endpoint`/`forcePathStyle` (Context7 `/aws/aws-sdk-js-v3`); `fluent-ffmpeg` archived 2025-05-22 (GitHub repo + issue #1324); MinIO community image/maintenance timeline and Chainguard free images (Chainguard blog 2025-10-27, Wikipedia, community reports).
- **Not verified (flag for `/plan-build`):** exact current npm versions of `bullmq`, `@nestjs/bullmq`, `@aws-sdk/*` (registry lookup was not permitted in this run — fetch via Context7 at implementation); MinIO's enforcement of a signed `Content-Length` on presigned `UploadPart` (TD-02 B) and default CORS `ETag` exposure (TD-01 A) — both must be proven by an integration test before relying on them; whether Chainguard's `minio` image entrypoint/user matches upstream defaults (TD-14).
- **Docker image impact:** `Dockerfile.dev` (`node:25.6.0-slim`) has no FFmpeg; TD-05 A + TD-15 C imply adding `ffmpeg` via `apt` to the image used by the worker (and the API container for in-process integration tests).
- **Out of scope noted as separate tasks:** frontend upload UI and player (Phase 03 frontend slice / Phase 05); custom thumbnail upload (Phase 04); publication/visibility (Phase 04); updating `docs/diagrams/software-arch.mermaid` once TD-04 resolves the "TBD" queue.
