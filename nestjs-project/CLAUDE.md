# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, object storage, queue, video worker) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

`docker compose up -d` brings up every service, including `video-worker` (it runs `npm run start:worker:dev` as its container command). Before the first `npm install` that command exits with 127; `video-worker` and `nestjs-api` have `restart: unless-stopped`, so Docker keeps restarting the worker (growing back-off, up to 1 min) until the dependencies exist — `docker compose restart video-worker` skips the wait. The API container (`nestjs-api`) only starts the container; the HTTP server still needs `npm run start:dev`.

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"; db, minio and valkey also "(healthy)"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`
- **MinIO:** `curl -f http://localhost:9000/minio/health/ready` — expect exit code 0 (HTTP 200)
- **Valkey:** `docker compose exec valkey valkey-cli ping` — expect `PONG`
- **Video worker:** `docker compose logs video-worker | grep 'listening on queue'` — expect `connected, listening on queue "video-processing"`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Environment file (first time only) — compose.yaml reads STORAGE_ACCESS_KEY/STORAGE_SECRET_KEY from it
cp .env.example .env

# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services (Compose service name = host name inside the Docker network):
- `nestjs-api` — NestJS API, port `3000`
- `video-worker` — video processing worker (same image and code as the API, entrypoint `src/worker.ts`, no HTTP port); scratch files in the named volume `video-scratch` mounted at `/var/tmp/streamtube`
- `db` — PostgreSQL 17, port `5432`, database `streamtube` (development), user/password `streamtube`; the test suites use the separate database `streamtube_test` in the same server (see "Test execution")
- `mailpit` — SMTP capture, SMTP `1025`, web UI/API `8025`
- `minio` — S3-compatible object storage, S3 API `9000`, web console `9001` (login: `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` from `.env`)
- `valkey` — queue backend for BullMQ (Redis protocol), port `6379`

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Verify MinIO and Valkey are ready
curl -f http://localhost:9000/minio/health/ready
docker compose exec valkey valkey-cli ping

# Check container logs
docker compose logs nestjs-api
docker compose logs video-worker
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/ (dist/main.js and dist/worker.js)
npm run start:prod                       # Run compiled API (node dist/main)
npm run start:worker                     # Run compiled worker (node dist/worker) — production
npm run start:worker:dev                 # Worker in watch mode, compiled to dist-worker/ (video-worker container command)

npm test                                 # Unit + integration tests (jest --runInBand)
npm run test:integration                 # Integration tests only (--runInBand)
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (--runInBand; needs video-worker up)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

**Tests never touch development data.** Every suite that cleans tables (unit/integration and e2e) runs on the dedicated database `streamtube_test`, in the same Postgres of the Compose (`db`), never on `streamtube`:

- The Jest `globalSetup` (`src/test/global-setup.ts`, in both configs) connects to the `postgres` database, creates `streamtube_test` if it does not exist and applies the migrations to it. No manual step is needed.
- The `setupFiles` entry `src/test/setup-test-env.ts` (both configs, after `dotenv/config`) sets `DB_NAME` and `DB_DATABASE` to `streamtube_test`, `STORAGE_BUCKET` to `streamtube-videos-test` and `QUEUE_PREFIX` to `streamtube-test` (suites that need isolation still pick their own bucket/prefix). Names in `src/test/test-environment.ts`.
- Before overriding them, `setup-test-env.ts` keeps the values the environment had — the resources the `video-worker` container reads — in `WORKER_DB_NAME`, `WORKER_STORAGE_BUCKET` and `WORKER_QUEUE_PREFIX`, falling back to the application defaults (`streamtube`, `streamtube-videos`, `streamtube`; constants `DEFAULT_*` in `src/config/*.config.ts`). A `WORKER_*` already set in the environment is kept (`??=`), so `WORKER_DB_NAME=other npm run test:e2e` points the full flow elsewhere.
- `cleanAllTables()` and the migrations suite refuse to run on any database other than `streamtube_test` (`assertTestDatabase`).
- **Exception — full upload flow** (`test/videos-upload-flow.e2e-spec.ts`): it needs the real `video-worker` container (phase-03-videos/TD-15 C), which reads the development database, bucket and queue prefix, so this suite points the API at `WORKER_DB_NAME`, `WORKER_STORAGE_BUCKET` and `WORKER_QUEUE_PREFIX` (it does not read the `.env` file itself; values come from the process environment loaded by `dotenv/config`, the container env, or the defaults). It never calls `cleanAllTables`: it creates its own user and, in `afterAll`, removes only what it created — its videos, its objects and multiparts in the bucket, its jobs (`queue.remove(videoId)`), its channel, user and tokens.

Integration and e2e suites share the test database (and the same MinIO and Valkey). They run in series: both scripts already pass `--runInBand`, so no extra flag is needed:

```bash
docker compose exec nestjs-api npm test           # unit + integration, in series
docker compose exec nestjs-api npm run test:e2e   # e2e, in series
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently. Also do **not** run `npm test` and `npm run test:e2e` at the same time in two processes — each command serializes its own suites, not the other's.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `start:worker`, `start:worker:dev`, `test:watch`, and any other persistent process. The worker normally runs as the `video-worker` container; to restart it use `docker compose restart video-worker` instead of running it by hand.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config", ".../src/test/setup-test-env.ts", ...]` — `dotenv/config` loads `.env` inside the Jest process (without it `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS); `setup-test-env.ts` must come right after it to move the suites to `streamtube_test` and the test bucket/prefix.
- `globalSetup: ".../src/test/global-setup.ts"` — creates and migrates `streamtube_test` before any suite. In `test/jest-e2e.json` the `rootDir` is `test/`, so the paths start with `<rootDir>/../src/test/`.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

**Hosts in `.env`:** every host is a Compose service name (`DB_HOST=db`, `MAIL_HOST=mailpit`, `QUEUE_HOST=valkey`, `STORAGE_INTERNAL_ENDPOINT=http://minio:9000`). The **only** exception is `STORAGE_PUBLIC_ENDPOINT` (`http://localhost:9000` in dev): it is the host the browser uses to reach MinIO and is used **only to sign presigned URLs handed to the client** — never for a container-to-container connection (per `phase-03-videos/TD-12`). SigV4 signs the host, so a URL signed for one host is rejected on another. The e2e suites run inside the container and override it to `http://minio:9000` in `test/setup-e2e-env.ts`.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

**Two outputs:** `nest-cli.json` has `deleteOutDir: true`. The API dev server compiles to `dist/`; the dev worker (`start:worker:dev`) compiles to `dist-worker/` through `tsconfig.worker.json`, so one recompilation does not wipe the other's output. `dist-worker/` is gitignored. Production uses one `npm run build` that emits both `dist/main.js` and `dist/worker.js`.

## Videos

Upload and processing of videos (phase 03). Plan: `docs/phases/phase-03-videos/`. Troubleshooting: `docs/troubleshooting/videos.md`.

**Flow:** the video bytes never pass through the API.

1. `POST /videos` with `{ filename, size_bytes, mime_type }` → creates the video as a draft (`rascunho`) with a unique `slug`, opens a multipart upload in MinIO and returns `{ id, slug, status, part_size, part_count }`.
2. For each part, `POST /videos/:id/part-urls` with `{ part_number }` → returns `{ part_number, url, content_length, expires_in }`. The client `PUT`s exactly `content_length` bytes **directly to the storage** at `url` (presigned, signed for `STORAGE_PUBLIC_ENDPOINT`).
3. `POST /videos/:id/upload/complete` → the API lists the parts, completes the multipart, checks the stored size, moves the video to `processando` and publishes job `process-video` (`{ videoId }`, `jobId = videoId`) on queue `video-processing`.
4. The `video-worker` consumes the job (concurrency 1): `ffprobe` metadata (duration, resolution, codecs, bitrate), `playback.mp4` (faststart remux, only when the codecs play in a browser), `thumbnail.jpg` (one frame) → status `pronto`, or `erro` with `failure_reason`.
5. `DELETE /videos/:id/upload` cancels a draft upload (aborts the multipart).

**Endpoints** (all require the JWT access token; a video of another channel answers `404 VIDEO_NOT_FOUND`):

| Method | Route | Success | Purpose |
|--------|-------|---------|---------|
| `POST` | `/videos` | `201` | Start upload (draft + multipart) |
| `POST` | `/videos/:id/part-urls` | `201` | Presigned URL of one part |
| `POST` | `/videos/:id/upload/complete` | `200` | Complete upload and enqueue processing |
| `DELETE` | `/videos/:id/upload` | `204` | Cancel upload |
| `GET` | `/videos/:slug` | `200` | Video data and status |
| `GET` | `/videos/:slug/stream` | `302` | Redirect to presigned URL (range requests, no full download) |
| `GET` | `/videos/:slug/download` | `302` | Redirect to presigned URL with `Content-Disposition: attachment` |
| `GET` | `/videos/:slug/thumbnail` | `302` | Redirect to presigned URL of the thumbnail |

Media routes answer `409 VIDEO_NOT_READY` unless the status is `pronto`. Error codes: `docs/phases/phase-03-videos/phase-03-videos.md` → `### Error Catalog`, plus the codes added in the review fixes (`docs/phases/phase-03-videos/progress.md` → "Correções da revisão — throttle, concorrência no complete e erros do storage"):

- `409 UPLOAD_NOT_FOUND` — `part-urls` and `upload/complete` when the multipart upload no longer exists in the storage (aborted or expired). Exception: if `upload/complete` finds the upload gone but the original object present (a previous complete reached the storage and only its answer was lost, e.g. after `503 STORAGE_TIMEOUT`), the call is recovered and the usual size check decides. The draft is kept (the sweeper removes it); the client starts a new upload. `DELETE …/upload` is idempotent: it answers `204` and deletes the draft even when the upload is already gone.
- `404 MEDIA_NOT_FOUND` — a media object read by the API (`HEAD`) is missing from the storage. Storage unavailability is not translated and stays `5xx`.
- `409 INVALID_VIDEO_STATE` is also what the loser of two concurrent `upload/complete` (or complete vs. cancel) receives: both run under a row lock (`SELECT … FOR UPDATE`) and the second re-reads the status.

Codes added in the second review ("Correções da segunda revisão" in `progress.md`) — nothing under the row lock waits forever:

- `409 UPLOAD_IN_PROGRESS` — `upload/complete` and `DELETE …/upload` when another complete/cancel of the same video holds the row lock for more than `VIDEO_ROW_LOCK_TIMEOUT` (10 s; `SET LOCAL lock_timeout` before the `SELECT … FOR UPDATE`, PostgreSQL `55P03`). Nothing changed; retry later.
- `503 STORAGE_TIMEOUT` — same two routes when one storage request made under the lock (`listParts`, `completeMultipartUpload`, `headObject`, `deleteObject`, `abortMultipartUpload`) does not answer within `STORAGE_REQUEST_TIMEOUT_MS` (30 s, `AbortSignal.timeout` passed as the SDK `abortSignal`). The transaction rolls back (the draft stays `rascunho`) and the lock is released. Both constants live in `src/videos/videos.constants.ts`.

**Rate limit:** the global `ThrottlerModule` (in `AuthModule`) allows 10 requests/min per client and route; that stays for `/auth/*`. `VideosController` overrides it with `@Throttle` to `VIDEOS_THROTTLE` (600 requests per 60 s per client and route, `src/videos/videos.constants.ts`), because a 10 GB upload signs 160 parts in a row. Above it: `429 Too Many Requests` (the throttler's own body, not the error envelope). Proven with the real guard in `test/videos-throttle.e2e-spec.ts`.

**Status** (`videos_status_enum`): `rascunho` (upload open) → `processando` (job queued or running) → `pronto` | `erro`. `failure_reason`: `SIZE_MISMATCH` (set by the API at complete), `PROBE_FAILED`, `SIZE_EXCEEDED`, `PROCESSING_TIMEOUT`, `RETRIES_EXHAUSTED` (set by the worker).

**Sweeper:** queue `video-maintenance`, job `sweep-videos`, scheduler `video-sweeper`, every `VIDEO_SWEEP_INTERVAL_MS`. Aborts multiparts older than `VIDEO_STALE_UPLOAD_HOURS` and removes their drafts; re-enqueues videos stuck in `processando` longer than `VIDEO_PROCESSING_TIMEOUT_MS`; and, before that, enqueues a video in `processando` for more than `VIDEO_MISSING_JOB_GRACE_MS` (2 min, `src/video-processing/video-processing.constants.ts`) that has **no job at all** in `video-processing` (`VideoProcessingQueue.enqueueIfMissing`; an existing job in any state is left alone and `processing_started_at` is not touched). That covers an enqueue lost with Valkey down: `upload/complete` waits at most `VIDEO_ENQUEUE_TIMEOUT_MS` (3 s, `src/videos/videos.constants.ts`) for the `queue.add` — the ioredis offline queue would otherwise hold the request for minutes — and answers `200` with the video in `processando`. Consumers (`@Processor`) are registered **only** in `WorkerModule`; the API only produces jobs.

**Environment variables** (keys in `.env.example`; add new keys to `.env` too):

| Variable | Dev value | Meaning |
|----------|-----------|---------|
| `STORAGE_INTERNAL_ENDPOINT` | `http://minio:9000` | S3 endpoint for API/worker containers |
| `STORAGE_PUBLIC_ENDPOINT` | `http://localhost:9000` | Host used only to sign URLs for the client |
| `STORAGE_REGION` | `us-east-1` | S3 region |
| `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` | — | S3 credentials; also MinIO root user/password in `compose.yaml` |
| `STORAGE_BUCKET` | `streamtube-videos` | Bucket (created on boot if missing) |
| `STORAGE_INTERNAL_URL_TTL_SECONDS` | `21600` | TTL of URLs the worker hands to FFmpeg |
| `STORAGE_PUBLIC_URL_TTL_SECONDS` | `900` | TTL of URLs handed to the client |
| `QUEUE_HOST` / `QUEUE_PORT` | `valkey` / `6379` | Valkey connection |
| `QUEUE_PREFIX` | `streamtube` | BullMQ key prefix (tests use their own) |
| `VIDEO_PART_SIZE_BYTES` | `67108864` | Multipart part size (64 MiB; e2e uses 5 MiB) |
| `VIDEO_PROCESSING_TIMEOUT_MS` | `7200000` | Job timeout (2 h) and stuck threshold of the sweeper |
| `VIDEO_PROCESSING_ATTEMPTS` | `3` | Attempts for transient failures |
| `VIDEO_SWEEP_INTERVAL_MS` | `900000` | Sweeper interval (15 min) |
| `VIDEO_STALE_UPLOAD_HOURS` | `24` | Age after which an open upload is aborted |
| `VIDEO_SCRATCH_DIR` | `/var/tmp/streamtube` | Worker scratch dir (`video-scratch` volume) |

**Upload size limit — fixed, not configurable:** the ceiling is 10 GB (`10737418240` bytes) because the challenge requires exactly "até 10GB". It is the single constant `VIDEO_MAX_SIZE_BYTES` in `src/videos/videos.constants.ts`, used by `CreateVideoDto` (`@Max`, `422` above it), by the 10000-part rule that validates `VIDEO_PART_SIZE_BYTES` (`env.validation.ts`) and by the worker (`SIZE_EXCEEDED`). The database protects it too, with the CHECK `CHK_videos_declared_size_bytes` (`declared_size_bytes > 0 AND <= 10737418240`, migration `CreateVideos`). There is no `VIDEO_MAX_SIZE_BYTES` environment variable.

**Tests:**

```bash
# Unit + integration, in series (database streamtube_test; real MinIO and Valkey with test bucket and QUEUE_PREFIX)
docker compose exec nestjs-api npm test
docker compose exec nestjs-api npm test -- src/videos src/video-processing   # only the video suites

# E2e against the Compose infrastructure — the full-flow suite needs the worker container
docker compose up -d video-worker
docker compose exec nestjs-api npm run test:e2e
docker compose exec nestjs-api npm run test:e2e -- videos-upload-flow        # only the full flow
```

`test/videos-upload-flow.e2e-spec.ts` uploads a generated MP4 in several parts straight to MinIO and waits for the real `video-worker` to reach `pronto` (and `erro` / `PROBE_FAILED` for an unreadable file). It fails in `beforeAll` if no worker is connected to `video-processing`. It is the only suite on the development database, bucket and queue prefix (the ones the worker container reads) and cleans up only what it creates; every other suite uses `streamtube_test` (see "Test execution").

**Worker logs** (`docker compose logs -f video-worker`):

- `connected, listening on queue "video-processing"` — worker is up
- `video <id>: processing started (attempt N)` / `video <id>: processing finished` — one job
- `video <id>: attempt N failed (<message>); will retry` — transient failure, will retry
- `video <id>: infrastructure unavailable (<message>); retrying in 15 s without spending an attempt` — Postgres or the storage unreachable (connection refused/reset/timed out, DNS, SQLSTATE class `08`, `57P01`–`57P03`; `isTransientInfrastructureError`): the job goes back to `delayed` with `job.moveToDelayed` + `DelayedError` (no attempt spent, no `failed` event) and the token of that run is dropped; the next delivery claims a new one. Repeats every `VIDEO_PROCESSING_INFRA_RETRY_DELAY_MS` (15 s) until the service is back
- `video <id>: processando without a job; enqueued` — the sweeper enqueued a lost job (see "Sweeper")
- `video-processing worker stopped with an error; restarting in 5 s` — `Worker.run()` rejected; it is called again after `VIDEO_WORKER_RESTART_DELAY_MS` unless the worker is closing. The `nestjs-api` and `video-worker` containers also have `restart: unless-stopped`
- `video <id>: marked as erro (<REASON>)` — final failure, `failure_reason` recorded
- `video <id>: not in processando; nothing to do` — a delivery found the video already finished (or gone)
- `video <id>: run <token> lost ownership; pronto not written` / `…another run took over…` / `…not marked as erro (<REASON>); the run lost ownership` — a duplicate delivery lost to a newer run of the same video, which owns the status
- `video <id>: failed (<REASON>) without a claim by this worker; …` — the run timed out before claiming (e.g. DB hung); the video stays `processando` and the sweeper re-enqueues it

**Run ownership** (BullMQ is at-least-once: lost lock, stalled job, two workers): each run first claims the video — `UPDATE videos SET processing_token = <new uuid>, processing_started_at = now() WHERE id = :id AND status = 'processando' RETURNING` — and `pronto` / `erro` are only written `WHERE processing_token = :token AND status = 'processando'`. The latest claimer wins; an outdated run logs and leaves the row alone. Scratch dir is `<VIDEO_SCRATCH_DIR>/<videoId>-<token>`. Playback/thumbnail keep deterministic keys (same original → same content) and only become visible through the conditional `pronto`.

**Deadline** (`VIDEO_PROCESSING_TIMEOUT_MS`): the abort signal reaches ffmpeg and every storage call of the run (`headObject`, `uploadFile`, `putObject`); the service re-checks it before `pronto`; the consumer races the run against the deadline, so the job fails with `UnrecoverableError(PROCESSING_TIMEOUT)` even if a call ignores the signal. The database has the last word: the `pronto` UPDATE also requires `processing_started_at + make_interval(secs => timeout) > clock_timestamp()` (`processing_started_at` is stamped by the claim with the database clock). With no row affected while the token still owns the video, the run fails with `PROCESSING_TIMEOUT` and `onFailed` marks `erro`. A claim that only answers after the deadline marks `erro`/`PROCESSING_TIMEOUT` with its own token (`markFailed`, same conditional path) instead of leaving an orphan token until the sweeper — log `video <id>: claimed after the deadline; marked as erro (PROCESSING_TIMEOUT)`.
- `sweep done: N multipart upload(s) aborted, N draft(s) removed, N video(s) re-enqueued` — sweeper run

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`. Two entrypoints: `src/main.ts` (HTTP API, `AppModule`) and `src/worker.ts` (video worker, `WorkerModule`, application context with no HTTP server).

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
