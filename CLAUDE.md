# CLAUDE.md

## Project Overview

StreamTube — a video sharing platform (YouTube-like). Users can upload, manage, and publish videos. Anonymous users can watch freely; social features (comments, subscriptions, likes) require authentication.

More info in the project overview: [docs/project-plan.md](docs/project-plan.md)

## Repository Structure

This is a monorepo with two main areas:

- `nestjs-project/` — Backend API (NestJS 11, TypeScript, Express). Contains modules for users, channels, videos, comments, etc.
- `docs/` — Project documentation, architecture diagrams, and planning.
- `next-frontend/` (Next.js) — not yet initialized

## Architecture (C4 Container Diagram)

See `docs/diagrams/software-arch.mermaid` for the full diagram. Key containers (Compose service name in parentheses):

- **Frontend** (Next.js) → calls API via REST; uploads video parts **directly to Object Storage** through presigned URLs; streams and downloads from Object Storage through presigned URLs
- **API** (Nest.js, `nestjs-api`) → business rules, auth, reads/writes DB; **coordinates** uploads (opens/completes the multipart upload and signs URLs — video bytes never pass through it), publishes processing jobs to the queue, sends emails
- **Video Worker** (Nest.js + FFmpeg, `video-worker`) → consumes jobs from the queue, extracts metadata, generates the thumbnail and, when the codecs play in a browser, a faststart playback file (otherwise the original is served), updates DB and storage; also runs the periodic sweeper
- **Database** (PostgreSQL, `db`) → users, channels, videos, comments, likes
- **Object Storage** (MinIO, S3-compatible, `minio`) → video files and thumbnails
- **Message Queue** (BullMQ on Valkey, `valkey`) → `video-processing` and `video-maintenance` queues
- **Email Service** (SMTP; Mailpit in dev, `mailpit`) → account confirmation and password recovery

```mermaid
C4Container
    title Container diagram for StreamTube
    Person(user, "User", "Watches; uploads when authenticated")
    Container(frontend, "Frontend", "Next.js")
    Container(api, "API", "Nest.js", "nestjs-api")
    Container(worker, "Video Worker", "Nest.js + FFmpeg", "video-worker")
    ContainerDb(db, "Database", "PostgreSQL", "db")
    ContainerDb(storage, "Object Storage", "MinIO", "minio")
    ContainerQueue(queue, "Message Queue", "BullMQ on Valkey", "valkey")
    System_Ext(email, "Email Service", "SMTP")
    Rel(user, frontend, "Uses", "HTTPS")
    Rel(frontend, api, "Calls", "REST")
    Rel(frontend, storage, "Uploads parts / streams", "Presigned URLs")
    Rel(api, db, "Reads/Writes")
    Rel(api, storage, "Opens/completes multipart, signs URLs")
    Rel(api, queue, "Publishes job")
    Rel(api, email, "Sends email", "SMTP")
    Rel(queue, worker, "Delivers job")
    Rel(worker, storage, "Reads original, saves playback/thumbnail")
    Rel(worker, db, "Updates")
```

## Docker Networking

This project runs entirely in Docker containers. When configuring connections between services (database, cache, queue, etc.), **always use the Docker Compose service name** as the host — never `localhost` or `127.0.0.1`.

Inside a container, `localhost` refers to the container itself, not the host machine or other containers. Services communicate through the Docker Compose network using their service names: `nestjs-api` (`3000`), `video-worker` (no port), `db` (`5432`), `mailpit` (`1025`/`8025`), `minio` (`9000` S3 API, `9001` console), `valkey` (`6379`). Compose file: `nestjs-project/compose.yaml`.

- **Correct:** `DB_HOST=db`, `QUEUE_HOST=valkey`, `STORAGE_INTERNAL_ENDPOINT=http://minio:9000` (Compose service names)
- **Wrong:** `DB_HOST=localhost`, `QUEUE_HOST=127.0.0.1`

This applies to all environment variables, configuration files, and code that references service hosts.

**Single exception — `STORAGE_PUBLIC_ENDPOINT`:** it is the storage host as seen by the **client** (`http://localhost:9000` in dev) and is used only to sign presigned URLs handed to the browser, never for a container-to-container connection. SigV4 signs the host, so the URL only works on the host it was signed for. Tests that run inside the container override it to `http://minio:9000`.

## Videos (phase 03)

Draft → direct multipart upload → complete → queue → worker → `pronto` / `erro`:

1. `POST /videos` creates the video as `rascunho` and opens a multipart upload in MinIO.
2. The client asks the API for a presigned URL per part (`POST /videos/:id/part-urls`) and `PUT`s each part **directly to MinIO**.
3. `POST /videos/:id/upload/complete` closes the multipart, moves the video to `processando` and publishes `process-video` on the `video-processing` queue.
4. `video-worker` extracts metadata with FFmpeg/ffprobe, generates the thumbnail and, for browser-compatible codecs, a faststart playback file, and sets `pronto` (or `erro` with `failure_reason`). A sweeper every 15 min cleans stale drafts and re-enqueues stuck videos.
5. `GET /videos/:slug/stream`, `/download` and `/thumbnail` redirect (`302`) to short-lived presigned URLs; streaming uses HTTP range requests on the storage.

Details (endpoints, env vars, tests, worker logs): `nestjs-project/CLAUDE.md` → "Videos". Plan and decisions: [docs/phases/phase-03-videos/](docs/phases/phase-03-videos/). Troubleshooting: [docs/troubleshooting/videos.md](docs/troubleshooting/videos.md).

## Working Principles

- **Single Responsibility:** each module, service, and function should have a clear, focused responsibility. Re-evaluate adherence at every step — when a module starts owning logic or entities that are not its own (e.g., a service creating an entity from another domain), extract it immediately into the proper module instead of deferring to a later corrective task.
- **Type Safety:** Strict TypeScript usage across all layers.
- **Testing:** Strong emphasis on pyramid testing at all levels to ensure reliability and maintainability.
- **Code Quality:** Use ESLint and Prettier for consistent code style. Code reviews should focus on readability, maintainability, and adherence to best practices.
- **Documentation:** Comprehensive docs for architecture, setup, and troubleshooting in `docs/`.

## Definition of Done (Technical)

A change is only considered complete when **all** of the following pass:

1. The relevant test suite passes (unit + integration + e2e affected by the change).
2. The full test suite passes before finishing the task.
3. TypeScript compiles cleanly: `npx tsc --noEmit` exits with code 0. Compilation errors must never be left as debt for future tasks.
4. Lint passes: `npm run lint`.

If any of these fails, the task is not done — fix the underlying issue before declaring completion.


## Git Conventions

- **Main branch:** `main` — never commit directly to it
- Branches: `feature/*`, `bugfix/*`, `hotfix/*`, `docs/*`
- **Commits:** short, descriptive messages focused on the "why" of the change
- **Workflow:** Git Flow conventions. Two long-lived branches:
  - `main` — stable, production-ready code 
  - `dev` — integration branch; all feature/bugfix/hotfix branches start from `dev` and merge back into `dev`
  - When `dev` is stable, it is merged into `main`

## Testing Policy

Every change must be tested. During development, run only the tests related to the modified code. Before finishing, always run the full test suite to ensure nothing is broken.

## Scope Limits

- Work on **one feature, fix, or refactoring at a time** — do not mix scopes
- Do not include cosmetic changes (formatting, renaming) alongside functional changes
- If something out of scope comes up during work, note it as a separate task instead of acting on it
- Focus on the defined scope for each task to ensure clarity and maintainability of the codebase.
- If you identify a necessary change that is out of scope, create a new issue or task for it instead of including it in the current work.

## Agent Skill Usage

When working on any task (planning, implementing, debugging, refactoring, 
reviewing, etc.), decompose the request into its underlying subtasks and 
concerns, then identify which available skills match any of them and activate 
those skills.

## Library Documentation Lookup

Before implementing any feature, you MUST use the **context7** MCP tool to look up the relevant library APIs and official documentation.

Always:

- Check the installed library version in the project manifest
- Retrieve the corresponding documentation using context7
- Cross-reference APIs to avoid deprecated or incompatible patterns
- Follow the official documentation over training data

Skip documentation lookup only for trivial operations such as:

- Variable declarations
- Basic control flow
- Simple CRUD using established project patterns

If a library is involved and there is uncertainty, documentation lookup is mandatory.
If the documentation returned does not match the installed version, flag the discrepancy before proceeding.