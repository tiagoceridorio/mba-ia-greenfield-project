---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-20T16:14:15-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-20T16:13:53-03:00"
issues:
  - id: IC-1
    status: resolved
    resolved_by: phase-03-videos/TD-12
    summary: "TD-06 rev. lê vídeo no worker por URL pré-assinada; TD-12 só assina c/ host público"
  - id: AMB-1
    status: resolved
    resolved_by: phase-03-videos/TD-01
    summary: "'sem impacto na performance' (upload 10GB) não tem critério verificável"
  - id: AMB-2
    status: resolved
    resolved_by: phase-03-videos/TD-11
    summary: "Quem pode fazer streaming/download de vídeo em rascunho (fronteira c/ Fase 04)"
  - id: AMB-3
    status: resolved
    resolved_by: phase-03-videos/TD-07
    summary: "'metadados' do processamento não enumerados (quais campos persistir)"
  - id: OQ-1
    status: resolved
    resolved_by: phase-03-videos/TD-01
    summary: "TD-01 pending — Upload Protocol (direct-to-storage contract)"
  - id: OQ-2
    status: resolved
    resolved_by: phase-03-videos/TD-02
    summary: "TD-02 pending — Upload Size Limit & Integrity Enforcement"
  - id: OQ-3
    status: resolved
    resolved_by: phase-03-videos/TD-03
    summary: "TD-03 pending — Upload Completion Trigger & Orphan Upload Cleanup"
  - id: OQ-4
    status: resolved
    resolved_by: phase-03-videos/TD-04
    summary: "TD-04 pending — Queue Technology"
  - id: OQ-5
    status: resolved
    resolved_by: phase-03-videos/TD-05
    summary: "TD-05 pending — Video Worker Topology (codebase & container)"
  - id: OQ-6
    status: resolved
    resolved_by: phase-03-videos/TD-06
    summary: "TD-06 pending — FFmpeg Integration Approach"
  - id: OQ-7
    status: resolved
    resolved_by: phase-03-videos/TD-07
    summary: "TD-07 pending — Processing Output Policy"
  - id: OQ-8
    status: resolved
    resolved_by: phase-03-videos/TD-08
    summary: "TD-08 pending — Processing Job Reliability (enqueue, retries, erro)"
  - id: OQ-9
    status: resolved
    resolved_by: phase-03-videos/TD-09
    summary: "TD-09 pending — Video Status Model"
  - id: OQ-10
    status: resolved
    resolved_by: phase-03-videos/TD-10
    summary: "TD-10 pending — Unique Video URL Identifier"
  - id: OQ-11
    status: resolved
    resolved_by: phase-03-videos/TD-11
    summary: "TD-11 pending — Media Delivery (Range/206, download, thumbnails)"
  - id: OQ-12
    status: resolved
    resolved_by: phase-03-videos/TD-12
    summary: "TD-12 pending — Storage Endpoint Topology (internal vs public presigned)"
  - id: OQ-13
    status: resolved
    resolved_by: phase-03-videos/TD-13
    summary: "TD-13 pending — S3 Client Library"
  - id: OQ-14
    status: resolved
    resolved_by: phase-03-videos/TD-14
    summary: "TD-14 pending — MinIO Container Image Source"
  - id: OQ-15
    status: resolved
    resolved_by: phase-03-videos/TD-15
    summary: "TD-15 pending — Test Strategy Against the Real Compose Infrastructure"
  - id: MD-1
    status: resolved
    resolved_by: phase-03-videos/TD-06
    summary: "I/O do remux faststart (passo de arquivo inteiro) indefinida: TD-06 condiciona ao TD-07"
advisories: []
---

# phase-03-videos — Validation

_Run notes (execução não interativa de `/plan-validate phase-03-videos`, 2026-12-20, 4ª rodada, após o `/plan-resolve` que fechou o IC-1) — suposições registradas em vez de perguntar:_

- _Preflight: `context.md` não está defasado — as 7 fontes em `sources_mtime` têm mtime igual ao registrado (`technical-decisions-phase-03-videos.md` = 16:13:53, igual ao valor gravado; `context.md` regenerado às 16:14:15). Frontmatter `kind: phase`, sem marcador `state:`._
- _`validation.md` anterior lido: 20 issues `resolved` preservadas (IC-1, AMB-1..3, OQ-1..15, MD-1). Nenhuma reaparece nesta rodada._
- _Check 8 (cross-slice) suprimido: a fase 03 tem exatamente 1 decisions doc `scope_type: phase` com `related_phases: [3]` (`phase-03-videos`). Sem `CC-N` / `MC-cross-N`._
- _Check 7 (UIG-N), a checagem de órfão `Scope: Frontend` e a de contract sync (Decisão #29) não disparam: `## UI Inventory` tem o placeholder **deferred** e nenhum TD tem `Scope: Frontend`._
- _Nenhuma regra customizada em `docs/rules/plan-validate/` (diretório inexistente): as seções de regras customizadas e de supressões foram omitidas._
- _A revisão do TD-12 (dois presigners, TTL interno de 6 h maior que o timeout do job) foi conferida contra a revisão do TD-06 (I/O por URL pré-assinada + scratch local), o TD-08 (`jobId=videoId`, retries) e o TD-11 (TTLs curtos das URLs do cliente): sem conflito novo. Os valores numéricos ainda abertos (tamanho de parte do TD-02, timeout do job, intervalo da varredura) foram tratados como parâmetros de implementação a fixar no `/plan-build`, não como decisões estratégicas faltantes — opção conservadora para não inventar issues._
- _A restrição de acesso só ao dono na Fase 03 (revisão do TD-11) sobrepõe uma âncora do próprio decisions doc, não um TD herdado nem uma convenção em `## Inherited Conventions`; por isso não gera `ICC-N`._

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._ _(UI inventory deferred — check not applicable.)_

## Resolved Issues

_Resolvidas por `/plan-resolve phase-03-videos` em 2026-12-20 (execução não interativa; as respostas do usuário vieram no prompt e foram usadas como Pass 1)._

- **AMB-1** _(resolved_by `phase-03-videos/TD-01`)_ — 'sem impacto na performance' (upload 10GB) não tem critério verificável. Critério fixado: a API nunca recebe nem bufferiza bytes do vídeo; o trabalho da API por upload é proporcional ao número de partes, não ao tamanho; um e2e confere que o objeto chega ao storage sem passar pela API. Registrado como Revision no TD-01.
- **AMB-2** _(resolved_by `phase-03-videos/TD-11`)_ — Quem pode fazer streaming/download de vídeo em rascunho. Opção (a): nesta fase streaming, download e thumbnail exigem autenticação e só o dono do canal acessa (os demais recebem 404); a Fase 04 abre o acesso para vídeos públicos/não listados conforme a visibilidade. Registrado como Revision no TD-11.
- **AMB-3** _(resolved_by `phase-03-videos/TD-07`)_ — 'metadados' do processamento não enumerados. Campos obrigatórios: `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec` (nullable), `container_format`, `bitrate`, `size_bytes`, `mime_type`, `playback_compatible`. Registrado como Revision no TD-07.
- **OQ-1** _(resolved_by `phase-03-videos/TD-01`)_ — TD-01 Upload Protocol → **A** (multipart S3, URL pré-assinada por parte; a API coordena init/sign/complete/abort).
- **OQ-2** _(resolved_by `phase-03-videos/TD-02`)_ — TD-02 Upload Size Limit & Integrity → **B** (tamanho de parte fixo na assinatura + checagem do tamanho real e ffprobe após o upload).
- **OQ-3** _(resolved_by `phase-03-videos/TD-03`)_ — TD-03 Completion Trigger & Orphan Cleanup → **A** (endpoint de conclusão chamado pelo cliente + varredura agendada de uploads abandonados).
- **OQ-4** _(resolved_by `phase-03-videos/TD-04`)_ — TD-04 Queue Technology → **A**, BullMQ + Valkey (`valkey/valkey:8-alpine`). Libraries: bullmq, @nestjs/bullmq.
- **OQ-5** _(resolved_by `phase-03-videos/TD-05`)_ — TD-05 Video Worker Topology → **A** (mesmo projeto NestJS, entrypoint de worker próprio, serviço próprio no `compose.yaml`).
- **OQ-6** _(resolved_by `phase-03-videos/TD-06`)_ — TD-06 FFmpeg Integration → **A** (wrapper próprio sobre `child_process.spawn`; ffmpeg/ffprobe instalados na imagem).
- **OQ-7** _(resolved_by `phase-03-videos/TD-07`)_ — TD-07 Processing Output Policy → **B com parâmetro**: codec compatível → remux faststart (`-c copy`) como rendição de streaming, com o original mantido para download; codec incompatível fica *pronto* servindo o original com `playback_compatible=false`; *erro* só quando o ffprobe não lê o arquivo ou o tamanho real passa de 10GB.
- **OQ-8** _(resolved_by `phase-03-videos/TD-08`)_ — TD-08 Job Reliability → **A** (enfileira após o commit, `jobId=videoId`, retries com backoff exponencial, worker idempotente; a varredura do TD-03 re-enfileira os travados).
- **OQ-9** _(resolved_by `phase-03-videos/TD-09`)_ — TD-09 Video Status Model → **A** (enum único rascunho/processando/pronto/erro; publicação fica para a Fase 04).
- **OQ-10** _(resolved_by `phase-03-videos/TD-10`)_ — TD-10 Unique Video URL Identifier → **B** (código aleatório curto de 11 caracteres URL-safe, UNIQUE no banco, retry ao violar a constraint `23505`).
- **OQ-11** _(resolved_by `phase-03-videos/TD-11`)_ — TD-11 Media Delivery → **B** (a API autoriza e responde com redirect para URL pré-assinada; o MinIO serve Range/206; bucket privado).
- **OQ-12** _(resolved_by `phase-03-videos/TD-12`)_ — TD-12 Storage Endpoint Topology → **A** (endpoint interno `minio:9000` + endpoint público só para assinar).
- **OQ-13** _(resolved_by `phase-03-videos/TD-13`)_ — TD-13 S3 Client Library → **A** (AWS SDK v3). Libraries: @aws-sdk/client-s3, @aws-sdk/s3-request-presigner.
- **OQ-14** _(resolved_by `phase-03-videos/TD-14`)_ — TD-14 MinIO Container Image → **A** (`cgr.dev/chainguard/minio` fixada por digest; bucket criado de forma idempotente pela API no boot; confirmado que `minio/minio:latest` não é acessível no registro).
- **OQ-15** _(resolved_by `phase-03-videos/TD-15`)_ — TD-15 Test Strategy → **C** (integração no jest contra MinIO/Valkey/Postgres do Compose + e2e do fluxo completo com o container do worker).
- **MD-1** _(resolved_by `phase-03-videos/TD-06`)_ — I/O do remux faststart (passo de arquivo inteiro) indefinida. Resolvido como Revision do TD-06 (Option A mantida, não é supersede) por `/plan-resolve phase-03-videos` em 2026-12-20 (execução não interativa, resposta do usuário no prompt): `ffprobe` e thumbnail leem pela URL pré-assinada GET (Range, sem baixar tudo); o remux lê a entrada pela URL pré-assinada e grava a saída no volume nomeado `video-scratch` (`/var/tmp/streamtube`, só no serviço `video-worker`); uma pasta `<videoId>-<attemptsMade>` por job, apagada num `finally` com sucesso ou falha, e as sobras apagadas no boot do worker; concorrência 1 (pior caso de ~10GB de scratch); upload da rendição em multipart com `Upload` de `@aws-sdk/lib-storage` (lib nova, incluída em Libraries do TD-06 e em `library-refs.md`).
- **IC-1** _(resolved_by `phase-03-videos/TD-12`)_ — TD-06 rev. lê vídeo no worker por URL pré-assinada; TD-12 só assina c/ host público. Opção (a), registrada como Revision do TD-12 (Option A mantida, não é supersede) por `/plan-resolve phase-03-videos` em 2026-12-20 (execução não interativa, resposta do usuário no prompt): o `StorageService` tem dois presigners. O interno assina com `http://minio:9000`, é usado só pelo worker (ffprobe, thumbnail, remux) e tem TTL de 6 horas, maior que o timeout do job. O público assina com o endpoint público as URLs do cliente (upload de partes, streaming, download, thumbnail), com os TTLs curtos do TD-11. Como a SigV4 inclui o host, cada URL só vale no endpoint com que foi assinada.
