---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-20T13:43:50-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-20T16:13:53-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-20T13:44:31-03:00"
  docs/phases/phase-01-configuracao-base/context.md: "2026-12-20T13:44:31-03:00"
  docs/phases/phase-02-auth/context.md: "2026-12-20T13:44:31-03:00"
  docs/phases/phase-02-auth-frontend/context.md: "2026-12-20T13:44:31-03:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-20T13:43:50-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Upload e Processamento de Vídeos
**Capabilities** (literal, `docs/project-plan.md`):

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** _Not specified._
**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.
**Affected subprojects:** _None explicitly mentioned in the Phase 03 section._
**Deferred subprojects:** _None._
**Sequencing notes:** "> Depende de: Fase 01, Fase 02". Intro sentence: "Upload de arquivos grandes sem travar o sistema, processamento automático do vídeo e geração de URL única."

**Neighbors (for boundary detection only):**

- **Phase 02:** Fase 02 — Cadastro, Login e Gerenciamento de Conta (Depende de: Fase 01)
- **Phase 04:** Fase 04 — Gerenciamento de Vídeos e Canal (Depende de: Fase 02, Fase 03)

_Run notes (non-interactive `/plan-context phase-03-videos`, 2026-12-20) — assumptions recorded instead of asking:_

- _`scope_prose` source: the slice's decisions doc has no `covers_capabilities`, so the monolithic fallback (all 9 Phase 03 bullets from `project-plan.md`) was used._
- _Target directory: `docs/phases/phase-03-videos/` (slug already carries the `phase-03-` prefix; follows the precedent of `phase-02-auth`, `phase-01-configuracao-base`)._
- _UI signal: the literal Step 0.5 rule (case-insensitive substring `UI`) fires on "arq**ui**vos" in the first capability bullet; no screen inventory exists. Most conservative non-blocking option chosen: **(b) deferred**. This matches the decisions doc, which places `next-frontend/` explicitly out of scope for this slice (backend only)._
- _Correlated decisions (Step 4): included `openapi-docs-nestjs` (backend nestjs-project); excluded `next-frontend-config-base`, `next-frontend-msw-foundation`, `next-frontend-openapi-typing` (next-frontend only)._

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Cross-layer | Upload Protocol (direct-to-storage contract) | decided | A (S3 multipart, per-part presigned URLs; API does init/sign-part/complete/abort) | — |
|     └─ Last revision: 2026-12-20 — Fixa o critério verificável de "sem impacto na performance" (AMB-1): a API… | | | | | | |
| phase-03-videos/TD-02 | phase | Backend | Upload Size Limit & Integrity Enforcement | decided | B (fixed part size in presigned URL + post-completion size/ffprobe check) | — |
| phase-03-videos/TD-03 | phase | Backend | Upload Completion Trigger & Orphan Upload Cleanup | decided | A (client-driven complete endpoint + scheduled sweeper) | — |
| phase-03-videos/TD-04 | phase | Backend | Queue Technology | decided | A (BullMQ on Valkey via @nestjs/bullmq; valkey/valkey:8-alpine) | bullmq, @nestjs/bullmq |
| phase-03-videos/TD-05 | phase | Repo-wide | Video Worker Topology (codebase & container) | decided | A (same NestJS project, worker entrypoint, own video-worker service) | — |
| phase-03-videos/TD-06 | phase | Backend | FFmpeg Integration Approach | decided | A (typed wrapper over child_process.spawn; ffmpeg/ffprobe in image) | @aws-sdk/lib-storage |
|     └─ Last revision: 2026-12-20 — Fecha a estratégia de I/O dos passos que leem o arquivo inteiro (MD-1), mantendo… | | | | | | |
| phase-03-videos/TD-07 | phase | Backend | Processing Output Policy (serve original vs remux vs transcode) | decided | B, with parameter (remux faststart if codec compatible; otherwise pronto serving original with playback_compatible=false; erro only if ffprobe fails or real size > 10GB) | — |
|     └─ Last revision: 2026-12-20 — Enumera os metadados obrigatórios do processamento (AMB-3): `duration_seconds`… | | | | | | |
| phase-03-videos/TD-08 | phase | Backend | Processing Job Reliability (enqueue, retries, *erro*) | decided | A (enqueue after commit, jobId=videoId, exp. backoff, idempotent worker; sweeper re-enqueues stuck) | — |
| phase-03-videos/TD-09 | phase | Backend | Video Status Model | decided | A (single enum rascunho/processando/pronto/erro) | — |
| phase-03-videos/TD-10 | phase | Cross-layer | Unique Video URL Identifier | decided | B (random 11-char URL-safe code, UNIQUE column, retry on 23505) | — |
| phase-03-videos/TD-11 | phase | Cross-layer | Media Delivery — Streaming (Range/206), Download, Thumbnails | decided | B (API authorizes, redirects to short-lived presigned GET; private bucket) | — |
|     └─ Last revision: 2026-12-20 — Fixa a política de acesso à mídia nesta fase (AMB-2): streaming, download e… | | | | | | |
| phase-03-videos/TD-12 | phase | Backend | Storage Endpoint Topology (internal vs public presigned host) | decided | A (internal minio:9000 for operations + public endpoint for signing only) | — |
|     └─ Last revision: 2026-12-20 — Separa os dois presigners do `StorageService` (IC-1), mantendo a Option A (não… | | | | | | |
| phase-03-videos/TD-13 | phase | Backend | S3 Client Library | decided | A (AWS SDK v3) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-14 | phase | Repo-wide | MinIO Container Image Source | decided | A (cgr.dev/chainguard/minio pinned by digest; bucket created on API boot) | — |
| phase-03-videos/TD-15 | phase | Backend | Test Strategy Against the Real Compose Infrastructure | decided | C (jest integration vs Compose MinIO/Valkey/Postgres + full-flow e2e with worker) | — |

_Source files:_

- phase-03-videos — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase, related_phases: [3])

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-11, phase-03-videos/TD-12, phase-03-videos/TD-13, phase-03-videos/TD-14 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-04, phase-03-videos/TD-05, phase-03-videos/TD-08 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-01, phase-03-videos/TD-02, phase-03-videos/TD-15 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-03, phase-03-videos/TD-09 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-03, phase-03-videos/TD-06, phase-03-videos/TD-07, phase-03-videos/TD-15 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-06, phase-03-videos/TD-15 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-10 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-07, phase-03-videos/TD-11, phase-03-videos/TD-15 |
| Download do vídeo pelo usuário | phase-03-videos/TD-07, phase-03-videos/TD-11, phase-03-videos/TD-15 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** the only option that meets 10GB + resumability on any S3-compatible backend while keeping credentials server-side; its extra endpoints are cheap in NestJS and the part-signing endpoint is where TD-02's size policy is enforced.
**Libraries:** —

**Revisions:**
- 2026-12-20 — Fixa o critério verificável de "sem impacto na performance" (AMB-1): a API nunca recebe nem bufferiza bytes do vídeo; o trabalho da API por upload é proporcional ao número de partes (init, assinatura de cada parte, complete/abort), não ao tamanho do arquivo; um teste e2e confere que o objeto chega ao storage sem passar pela API. _Rationale:_ a capability "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance" não tinha critério de aceite; o usuário escolheu este critério para torná-la testável.

### phase-03-videos/TD-02

**Recommendation:** the cap is enforced by the storage signature, not by client honesty, at negligible extra cost; if MinIO's handling of the signed `Content-Length` proves unreliable in the integration test, A is the fallback with the same post-checks.
**Libraries:** —

### phase-03-videos/TD-03

**Recommendation:** with TD-01 A the API already executes the completion call, so it knows the exact moment the object exists; the sweeper is mandatory anyway because MinIO cannot abort stale multipart uploads by lifecycle rule.
**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** best NestJS fit, and retries/dedup/repeatables cover TD-03 and TD-08 without custom plumbing; prefer a Valkey image to sidestep Redis 8 licensing questions (BullMQ supports it).
**Libraries:** bullmq, @nestjs/bullmq

### phase-03-videos/TD-05

**Recommendation:** delivers a separate worker container now with no refactor and no duplication; the module boundary (`VideoProcessingModule` imported only by `WorkerModule`) keeps the split extractable later.
**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** avoids an archived dependency and, for metadata + thumbnail, reads only the byte ranges FFmpeg needs; switch to C only for steps that must read the whole file (depends on TD-07).
**Libraries:** @aws-sdk/lib-storage

**Revisions:**
- 2026-12-20 — Fecha a estratégia de I/O dos passos que leem o arquivo inteiro (MD-1), mantendo a Option A (não é supersede): (i) `ffprobe` e a extração da thumbnail leem o objeto direto pela URL pré-assinada GET, por Range, sem baixar o arquivo; (ii) o remux faststart do TD-07 lê a entrada pela URL pré-assinada e grava a saída num arquivo local, no volume nomeado `video-scratch`, exclusivo do worker e montado em `/var/tmp/streamtube` no serviço `video-worker` do `compose.yaml` (`+faststart` exige saída buscável, não aceita pipe); (iii) cada job usa a pasta `<videoId>-<attemptsMade>` dentro do volume e a apaga num `finally`, com sucesso ou falha, e no boot o worker apaga as pastas que sobraram (idempotência do TD-08 em retry); (iv) a concorrência do worker de processamento é 1, então o pior caso de scratch é ~10GB; (v) a rendição sobe para o storage em multipart com `Upload` de `@aws-sdk/lib-storage`. _Rationale:_ a Recommendation deixava a estratégia de arquivo inteiro condicionada ao TD-07; com o TD-07 decidido como remux, o usuário fixou o I/O (entrada por URL pré-assinada, só a saída em disco local), o lugar do scratch e a limpeza.

### phase-03-videos/TD-07

**Recommendation:** guarantees the Range-streaming requirement for accepted files without transcoding cost; keeping the original for download preserves fidelity. Option C can be added later as a fallback rendition for rejected codecs.
**Libraries:** —

**Revisions:**
- 2026-12-20 — Enumera os metadados obrigatórios do processamento (AMB-3): `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec` (nullable), `container_format`, `bitrate`, `size_bytes`, `mime_type`, `playback_compatible`. Eles definem as colunas da entidade de vídeo e o contrato de saída do job do worker. _Rationale:_ a capability "extração de duração e metadados" não dizia quais campos persistir; o usuário fixou a lista.

### phase-03-videos/TD-08

**Recommendation:** with `jobId = videoId` and an idempotent worker, duplicates are harmless and the sweeper already required by TD-03 closes the dual-write gap; outbox (B) is the upgrade path if lost enqueues show up in practice. (If TD-04 picks a Postgres-backed queue, the gap disappears by sharing the transaction.)
**Libraries:** —

### phase-03-videos/TD-09

**Recommendation:** satisfies the requirement literally and keeps publication as an orthogonal concern for Phase 04, avoiding a combinatorial single enum.
**Libraries:** —

### phase-03-videos/TD-10

**Recommendation:** the only option that is short *and* unguessable, which unlisted videos in Phase 04/05 depend on; the UNIQUE constraint turns "never conflicts" into a database guarantee.
**Libraries:** —

### phase-03-videos/TD-11

**Recommendation:** Range/206 is served by the storage that already implements it, the API keeps authorization, and the bucket stays private for Phase 04/05 visibility rules; A is kept only as a mental model for what the e2e asserts.
**Libraries:** —

**Revisions:**
- 2026-12-20 — Fixa a política de acesso à mídia nesta fase (AMB-2): streaming, download e thumbnail exigem autenticação e só o dono do canal acessa; qualquer outro usuário recebe 404 (não 403, para não revelar a existência do vídeo). A Fase 04 abre o acesso para vídeos públicos/não listados conforme a visibilidade. Isto sobrepõe, para a Fase 03, a âncora "streaming/download must be reachable anonymously" do topo deste documento. _Rationale:_ o vídeo nasce como rascunho e publicação/visibilidade pertencem à Fase 04; o usuário escolheu a opção (a) do AMB-2.

### phase-03-videos/TD-12

**Recommendation:** the only option that needs no host-machine changes and follows the service-name rule verbatim; it also maps 1:1 to production (internal VPC endpoint vs public domain).
**Libraries:** —

**Revisions:**
- 2026-12-20 — Separa os dois presigners do `StorageService` (IC-1), mantendo a Option A (não é supersede): (i) o presigner **interno** assina com o endpoint interno `http://minio:9000` e só o worker o usa, para `ffprobe`, thumbnail e remux faststart (revisão de 2026-12-20 do TD-06); o TTL dessas URLs é de 6 horas, o bastante para o remux de um arquivo de 10GB, e o timeout do job de processamento é menor que esse TTL; (ii) o presigner **público** assina com o endpoint público e gera as URLs entregues ao cliente (upload de partes, streaming, download e thumbnail), com os TTLs curtos do TD-11; (iii) como a assinatura SigV4 inclui o host, cada URL só vale no endpoint com que foi assinada, e uma URL interna nunca é entregue ao cliente nem uma pública usada pelo worker. _Rationale:_ ao pé da letra, "public endpoint used only for signing" fazia o FFmpeg do container `video-worker` receber um host que não alcança o MinIO pela rede do Compose; o usuário escolheu a opção (a) do IC-1.

### phase-03-videos/TD-13

**Recommendation:** provider-neutral and able to presign every command the TD-01/TD-02 protocol needs; the verbosity is contained in a single `StorageService`.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-14

**Recommendation:** the only option that is pullable, maintained and free without build burden; mitigate the `latest`-only tag by pinning the image **digest** in `compose.yaml` and bootstrapping buckets with the matching `minio-client` image (or the API's own idempotent `CreateBucket` on boot). Note: the S3-neutral client (TD-13 A) keeps a future swap to SeaweedFS/Garage/RustFS cheap if the challenge constraint is relaxed.
**Libraries:** —

### phase-03-videos/TD-15

**Recommendation:** matches the project's pyramid principle and the challenge's "against real Compose infra" requirement; the incremental cost (FFmpeg in the API dev image, which TD-05 A already makes trivial) is small.
**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem: the factory function can be imported as a plain function by `data-source.ts` while also serving as a DI injection token inside NestJS. Building a custom module recreates solved functionality; third-party packages carry maintenance risk.

**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — First-class integration with `@nestjs/config` via `validationSchema`, requiring zero custom wiring. Handles string-to-number coercion natively. Using a different tool for env validation vs. request validation is reasonable — env config is validated once at startup, DTOs are validated per-request. Zod is elegant but adds a third validation paradigm to the project.

**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (Namespaced/grouped with registerAs) — The project roadmap explicitly calls for auth, email, and storage in upcoming phases. Namespaced configs provide clear file boundaries per domain, typed injection via `ConfigType<typeof databaseConfig>`, and natural scalability. The `registerAs()` factory is dual-purpose: DI token inside NestJS and plain importable function for `data-source.ts`. Initial files for Phase 01: `src/config/database.config.ts`, `src/config/app.config.ts`.

**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** Option A (Shared registerAs factory) — Natural outcome of choosing `@nestjs/config` with `registerAs`. The factory is already callable by design. `data-source.ts` imports it, calls `dotenv.config()`, then calls the factory. Zero duplication, minimal code, no extra abstraction.

**Libraries:** `dotenv` (transitive via `@nestjs/config`)

### phase-02-auth/TD-01

**Recommendation:** Argon2id — For a greenfield project in 2026, Argon2id is the OWASP-recommended choice. The native build dependency is a one-time Docker setup cost. The project has no legacy constraints favoring bcrypt. OWASP minimum: 19MiB memory, 2 iterations.

**Libraries:** `argon2@^0.41.x`

### phase-02-auth/TD-02

**Recommendation:** Option A (@nestjs/passport) — The project plan includes only email/password auth for now, but the plugin architecture costs little and future phases may add social login. Aligns with official NestJS docs, making onboarding and maintenance easier.

**Note:** Decision deliberately diverged from the Recommendation during implementation — custom guards were preferred over `@nestjs/passport` to keep the dependency surface smaller; social login is not on the near-term roadmap, so the plugin-architecture benefit did not justify the extra abstraction layer.

**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-03

**Recommendation:** Option A (Refresh Token Rotation) — Provides the strongest security model with automatic theft detection. The DB write overhead is acceptable for a video platform (auth refresh is infrequent vs. video operations). PostgreSQL is already in the stack, so no new infrastructure needed. Race conditions can be mitigated with a short grace period for the old token.

**Libraries:** —

### phase-02-auth/TD-04

**Recommendation:** Option B (Random Opaque Tokens in DB) — Revocability is important: when a user requests a new password reset, previous tokens should be invalidated. The DB table is trivial to implement, and the tokens table can also serve future needs (e.g., API keys). Keeps email tokens decoupled from the JWT auth system.

**Libraries:** —

### phase-02-auth/TD-05

**Recommendation:** Option A (@nestjs-modules/mailer) — Best NestJS integration with minimal boilerplate. Supports SMTP (matching the architecture diagram), works with MailHog/Mailpit for local development without external dependencies, and scales to any SMTP provider in production. Template engine support (Handlebars) simplifies email formatting. No vendor lock-in.

**Libraries:** `@nestjs-modules/mailer@^2.x`, `handlebars@^4.x`

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — This is a backend-only project (no shared schemas with frontend), so Zod's single-source-of-truth advantage is less impactful. class-validator is the documented NestJS approach, and the project already uses decorators extensively (TypeORM entities, NestJS DI). Fewer integration surprises with NestJS 11.

**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — Provides machine-readable error codes that the Next.js frontend can switch on, without the overhead of RFC 9457's URI-based type system. The project is single-consumer (first-party frontend), so a simple `{ statusCode, error, message }` format with domain codes balances clarity and simplicity. The custom filter cost is low — two small files.

**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Option A (@nestjs/throttler) — Native NestJS integration is decisive: the guard system allows scoping rate limiting to `AuthModule` only via module-level `APP_GUARD`, with `@SkipThrottle()` for exemptions. The project is single-instance with no distributed requirements, so in-memory storage is sufficient. Using express-rate-limit would bypass NestJS's DI and guard lifecycle for no clear benefit.

**Libraries:** `@nestjs/throttler@^6.x`

### phase-02-auth/TD-09

**Recommendation:** Option B (Opaque) — Since DB lookup is mandatory (TD-03), JWT signature adds no security value. Opaque tokens are shorter, leak no data, and are simpler to generate.

**Note:** Decision deliberately diverged from the Recommendation — JWT was kept to reuse the access-token signing/verification infrastructure (`@nestjs/jwt`), trading token size and base64-readability for a single token format across the codebase.

**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-10

**Recommendation:** Option A — The platform is a video sharing service with URL-based channel handles. A strict `[a-z0-9_]` allowlist is the simplest and most portable choice: no extra dependencies, no edge cases around hyphen positioning, and the `user_<random>` fallback provides a valid handle even for extreme email prefixes. Hyphens can always be added in a future iteration if user feedback justifies it.

**Libraries:** —

### phase-02-auth-frontend/TD-01

**Recommendation:** Three reasons. (1) **Architectural fit.** The strict-BFF model in `next-frontend-config-base/TD-03` already nominates the Route Handler as the only NestJS caller; cookie-based sessions are the natural match, and Auth.js's framework adds layers between the BFF and the cookie that buy nothing because the backend is the auth authority — Auth.js's value (DB adapters, OAuth providers, magic-link, `getServerSession` helpers) is mostly unused in this configuration. (2) **Smaller blast radius.** A ~50-LOC session helper is grep-friendly, debuggable, and test-friendly via the existing MSW+BFF integration test pattern; a misconfigured Auth.js callback is a longer fault-isolation loop. (3) **Compatibility with Next.js 16 / React 19.** Built-in `next/headers` `cookies()` is the canonical primitive both runtimes already use; Auth.js v5 versions track Next.js majors with a lag, adding compatibility risk that Option A does not have. Option C is rejected as unsafe (`localStorage` for refresh tokens) and architecturally regressive (loses RSC personalization).
**Libraries:** —

### phase-02-auth-frontend/TD-02

**Recommendation:** Three reasons. (1) **Defense in depth on the cookie content** — `httpOnly` blocks JS, encryption blocks accidental log/proxy inspection; the marginal cost is one ~3KB dep. (2) **Single cookie to manage** simplifies logout (one `session.destroy()` call) and avoids the orphan-cookie failure mode of Option A. (3) **Room to carry minimal user metadata** (`userId`, `email`, `channelSlug`) lets `app/layout.tsx` RSC render the authenticated chrome (avatar, channel name) without a per-render `/auth/me` round-trip — Phase 04+ gains compound here. Option A is a viable downgrade if the team rejects `iron-session` for any reason; the migration A→B (or B→A) is a one-Route-Handler refactor with no test changes downstream because the BFF interface is unchanged. Option C is rejected: it solves a problem (server-side revocation) the project does not have at the cost of infrastructure the project does not own.
**Libraries:** iron-session

### phase-02-auth-frontend/TD-03

**Recommendation:** The single-flight detail is non-trivial and goes in the helper from day one — tested by MSW with a "two concurrent intercepted upstream calls; one refresh expected" assertion. Option B's client-driven pattern is rejected because it doesn't replace Option A (RSC still needs server-side refresh) — adopting B means doing both. Option C's pre-emptive timer is rejected because the failure modes (multiple tabs, sleep/wake) outweigh the latency saving and force a `"use client"` shell near the root.
**Libraries:** —

### phase-02-auth-frontend/TD-04

**Recommendation:** Three reasons. (1) **Decoupled from TD-05** — works with Route Handlers OR Server Actions; the form code does not change if TD-05 is revisited later. (2) **Aligned with shadcn's canonical form primitive** — the project already commits to `radix-nova` shadcn (`components.json`); `npx shadcn@latest add form` produces react-hook-form wrappers; choosing react-hook-form means using the supported primitive instead of hand-rolling around it. (3) **Zod-first developer ergonomics match the rest of the FE foundation** — `next-frontend-config-base/TD-01` chose Zod 4 for env; the same schemas-as-source-of-truth pattern carries to forms with zero new validator paradigm. Option B is rejected for impedance with shadcn's primitive and for over-investing in progressive-enhancement that the strict-BFF model does not require. Option C is rejected for the per-field boilerplate and the loss of client-side feedback on a project that values quick, type-safe form iteration.
**Libraries:** react-hook-form, @hookform/resolvers

### phase-02-auth-frontend/TD-05

**Recommendation:** Three reasons. (1) **Strict-BFF alignment.** `next-frontend-config-base/TD-03` named Route Handlers as the BFF surface; Option A keeps every mutation visible under `app/api/**`. (2) **Test scaffold already exists** — `next-frontend/CLAUDE.md` § Testing and `next-frontend-msw-foundation` were authored for Route-Handlers-as-functions; Option A reuses them with zero invention. (3) **Single mutation surface** — Phase 02 sets the precedent for Phases 03–07; uniformity beats per-mutation idiom-picking when the cost of inconsistency compounds (Option C). Option B has real ergonomic appeal for the simplest forms but fragments the BFF surface and forces test-pattern reinvention; if the team later wants progressive enhancement for specific forms, the migration A→B is per-form and doesn't require touching unrelated routes — A is the safer default and the cheaper baseline.
**Libraries:** —

### phase-02-auth-frontend/TD-06

**Recommendation:** Two reinforcing reasons. (1) **No first-render flicker, no round-trip** — the session is delivered in the same response as the page HTML; the Client Provider hydrates with the correct initial state; users never see "Login" briefly turn into their avatar. (2) **No new BFF endpoint** — the cookie is the source of truth, RSC reads it, the Provider broadcasts it; the BFF surface stays minimal. The `router.refresh()` requirement after mid-session mutations is a small price (one line in the relevant mutation handler) for the structural benefits. Option B is rejected for the double-read-and-flicker; Option C is dominated by Option B and rejected.
**Libraries:** —

### phase-02-auth-frontend/TD-07

**Recommendation:** Three reasons. (1) **First-paint-correct** — the user sees the right outcome on the first paint, no skeleton, no flicker. (2) **Single integration pattern across both flows** — confirmation is RSC-only; reset is RSC + Client form (TD-04, TD-05 patterns reused) — both share the "RSC owns the token, Client Component owns the input" split. (3) **Email-prefetch behavior** is solved at the backend's idempotent-confirmation level (a small note for `/plan-build` to confirm; not a separate TD). Option B's Route-Handler-as-link-target adds redirects for no clean gain. Option C is dominated.
**Libraries:** —

### openapi-docs-nestjs/TD-01

**Recommendation:** `@nestjs/swagger` — é a única opção que preserva as decisões anteriores (`class-validator` em TD-06 de phase-02-auth) sem re-platform; o CLI plugin com `classValidatorShim: true` aproveita os decoradores `class-validator` existentes para inferir schemas, mantendo o boilerplate baixo. Nestia tem mérito técnico real mas o custo de migração do stack de validação inviabiliza-a sem uma decisão upstream de supersede de TD-06. Manual authoring é descartado.

**Libraries:** @nestjs/swagger

**Revisions:**

- 2026-05-12 — Esclarece que o CLI plugin (`classValidatorShim: true`) cobre apenas inferência de schemas de DTOs a partir de `class-validator`; documentação de operações, respostas tipadas por status code, contratos de erro (alinhados ao envelope de phase-02-auth/TD-07) e exemplos exigem decoradores explícitos (`@ApiOperation`, `@ApiResponse`, `@ApiBody`, `@ApiParam`, `@ApiQuery`, `@ApiExtraModels`). _Rationale:_ openapi.json gerado pelo bootstrap atual está genérico — sem detalhes de parâmetros, schemas de retorno por status, nem contratos de erro — porque a base instalada se apoiou só na introspecção automática. Esta revisão fixa que enriquecimento via decoradores explícitos faz parte da Option A escolhida, não é trabalho fora do escopo do TD.

### openapi-docs-nestjs/TD-02

**Recommendation:** Ambos (Runtime UI + `openapi.json` exportado) — o custo marginal sobre Option A é apenas um npm script (~15 linhas) e o benefício é uma fundação correta para futura integração FE (codegen offline) sem perder a UI interativa que dev/QA usam. Option B sozinho pune a experiência de desenvolvimento em dev/local; Option A sozinho compromete o pipeline de codegen futuro. Combinar é dominante.

**Libraries:** —

### openapi-docs-nestjs/TD-03

**Recommendation:** Apenas em dev/staging (desabilitada em prod via env flag) — alinha com a postura defensiva já estabelecida em phase 02 e não compromete consumidores legítimos (o `openapi.json` commitado em TD-02 cumpre o papel de "spec consultável fora da UI"). Re-abrir como Option A ou C é trivial no futuro se um caso de uso de API pública aparecer.

**Libraries:** —

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, ... _(from phase 01)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; the same factory is importable as a plain function... _(from phase 01)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports `databaseConfig` and calls it as a plain function. _(from phase 01)_
- Database connection parameters (host, port, etc.) are sourced from a single `databaseConfig` factory — never duplicated between `AppModule`... _(from phase 01)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory` returning options... _(from phase 01)_

## Inherited Deferred Capabilities

| Capability | Status | Origin phase | Rationale |
|-----------|--------|--------------|-----------|
| Telas de frontend | deferred | phase-01-configuracao-base | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| Telas de cadastro, login, confirmação de conta e recuperação de senha | deferred | phase-02-auth | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| "Confirmação de conta via e-mail com link de ativação" | deferred | phase-02-auth-frontend | deferred_to_next_phase — UI landing screen de-scoped 2026-05-14; FE confirmation flow (TD-07) picked up by a future phase. BE side unchanged in `phase-02-auth`. |
| "Logout" | deferred | phase-02-auth-frontend | deferred_to_next_phase — logout button lives inside authenticated chrome (typically Phase 04). Phase 02 still implements POST `/api/auth/logout` (BFF route handler + `session.destroy()`) so the contract is ready when the chrome lands. |
| "Recuperação de senha (destination screen / set-new-password)" | deferred | phase-02-auth-frontend | deferred_to_next_phase — `/forgot-password` ships this phase sending the e-mail; the reset-password destination screen is absent from Figma → link destination remains a 404 until a later phase delivers the screen via `/screen-inventory` extension run. Documented as a known gap. |
| "Telas de cadastro, login, confirmação de conta e recuperação de senha" | deferred | phase-02-auth-frontend | a tela de confirmação da conta não será implementada nesta fase corrente, será adiada — the umbrella bullet's full coverage requires the confirmação and reset-password destination screens; both are deferred per Non-UI rows above. The 3 ship-this-phase telas (signup, login, forgot-password) are inventoried and covered by their own verbs; the umbrella bullet itself is deferred to the phase that lands the missing screens. |

## UI Inventory

_No screen inventory — UI↔API sync deferred. Run /screen-inventory phase-03-videos and then rerun /plan-context phase-03-videos to activate UI checks._

## Non-UI / Deferred Capabilities

_None._

## Testing Requirements

### nestjs-project

| Artifact type | Required layers |
|---------------|-----------------|
| Entity (`*.entity.ts`) | Integration: constraints, defaults, `select: false` |
| Service with branching + DB | Unit: branch logic (mock repo) + Integration: DB contract |
| Service with DB only (no branching) | Integration: DB contract |
| Service with configured lib (JWT, cache) | Unit: real lib with test config |
| Service with side-effect dep (email, storage) | Integration: real capture service (Mailpit) or local adapter |
| Module with configured imports | Unit: compilation test |
| Controller | E2E only — do NOT write unit tests |
| DTO | E2E: one validation wiring test per endpoint |
| Guard (delegates to service for business logic) | E2E + Unit if complex internal logic |
| Guard (simple, delegates to Passport) | E2E only |
| Strategy (Passport) | E2E via guard |
| Pipe (custom transformation/validation) | Unit |
| Interceptor (response transform, logging) | Unit and/or E2E |
| Exception Filter | Unit + E2E |
| Middleware | E2E |

_Source: `testing-guide-nestjs-project` § 3 (Feature Implementation Checklist). Queue/worker/storage types not listed above are covered in that skill's `artifacts/future-types.md` and `references/external-systems.md`._

### next-frontend

_Out of scope for this slice (decisions doc: frontend explicitly excluded by the challenge brief) — no testing requirements apply._
