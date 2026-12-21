# Troubleshooting — upload e processamento de vídeos

Guia de diagnóstico do fluxo da fase 03 (`docs/phases/phase-03-videos/`). Todos os comandos rodam **no host**, dentro de `nestjs-project/`, e falam com os serviços do Compose (`db`, `minio`, `valkey`, `nestjs-api`, `video-worker`).

Fluxo de referência: `POST /videos` cria o rascunho e abre o multipart → o cliente envia cada parte direto ao MinIO por URL pré-assinada (`POST /videos/:id/part-urls`) → `POST /videos/:id/upload/complete` fecha o multipart, muda o vídeo para `processando` e publica o job `process-video` na fila `video-processing` → o `video-worker` grava metadados, `playback.mp4` e `thumbnail.jpg` e muda o status para `pronto` (ou `erro`).

---

## 1. URL pré-assinada recusada (host diferente)

**Sintoma:** o `PUT` da parte (ou o `GET` do `Location` de `/stream`, `/download`, `/thumbnail`) volta `403` com `SignatureDoesNotMatch`, ou a conexão falha (`ECONNREFUSED`, `ENOTFOUND`).

**Causa:** a assinatura SigV4 inclui o header `Host`. A URL só vale para o host com que foi assinada. As URLs entregues ao cliente são assinadas com `STORAGE_PUBLIC_ENDPOINT`; as URLs que o worker usa no FFmpeg são assinadas com `STORAGE_INTERNAL_ENDPOINT` (per `phase-03-videos/TD-12`). Trocar o host da URL depois de assinada (proxy reescrevendo o `Host`, `localhost` ↔ `minio`, `127.0.0.1` ↔ `localhost`) invalida a assinatura.

**Como resolver:**

- `STORAGE_PUBLIC_ENDPOINT` precisa ser exatamente o host que o cliente usa para chegar ao MinIO. No dev, o navegador do host usa `http://localhost:9000` (valor do `.env.example`).
- Quem consome a URL de dentro de um container (os e2e, que rodam no `nestjs-api`) não alcança `localhost:9000`. Por isso `test/setup-e2e-env.ts` força `STORAGE_PUBLIC_ENDPOINT=http://minio:9000` nos e2e.
- `STORAGE_PUBLIC_ENDPOINT` é o único endereço fora do Compose na configuração, e serve só para assinar URLs. Conexões entre containers usam `STORAGE_INTERNAL_ENDPOINT=http://minio:9000`.
- `403` com `AccessDenied` / `Request has expired` é outra coisa: a URL passou do TTL (`STORAGE_PUBLIC_URL_TTL_SECONDS`, 900 s). Peça uma URL nova.
- O `PUT` da parte precisa ter **exatamente** `content_length` bytes (devolvido por `part-urls`). Partes de tamanho diferente fazem o complete responder `409 UPLOAD_INCOMPLETE`.

---

## 2. Upload preso em `rascunho`

**Sintoma:** o vídeo fica em `rascunho` e nunca muda.

**Causa:** o cliente abriu o upload (`POST /videos`) mas não chamou `POST /videos/:id/upload/complete`, nem cancelou com `DELETE /videos/:id/upload`. O multipart continua aberto no MinIO, ocupando espaço com as partes já enviadas.

**O que acontece sozinho:** o sweeper (job `sweep-videos` da fila `video-maintenance`, a cada `VIDEO_SWEEP_INTERVAL_MS` = 15 min) aborta os multiparts iniciados há mais de `VIDEO_STALE_UPLOAD_HOURS` (24 h) e apaga os rascunhos correspondentes. Multiparts órfãos, sem linha no banco, também são abortados. O MinIO não aborta multipart parado por regra de lifecycle, por isso o sweeper existe (per `phase-03-videos/TD-03`).

**Como verificar:**

```bash
# Rascunhos e idade
docker compose exec db psql -U streamtube -c \
  "select id, slug, upload_id, created_at from videos where status = 'rascunho' order by created_at"

# Multiparts abertos no bucket
docker compose exec minio mc ls --incomplete --recursive local/streamtube-videos

# Última varredura
docker compose logs video-worker | grep 'sweep done'
```

O log da varredura tem o formato `sweep done: N multipart upload(s) aborted, N draft(s) removed, N video(s) re-enqueued`. Se nada aparece, confira se o `video-worker` está no ar: o scheduler é registrado quando o worker sobe.

---

## 3. Vídeo preso em `processando`

**Sintoma:** o upload foi completado, mas o vídeo não sai de `processando`.

**Causas possíveis:**

- O `video-worker` está parado ou caiu. Sem worker, os jobs ficam em `wait`.
- O worker morreu no meio do job, ou o enqueue falhou depois do commit `rascunho → processando` (dual-write).
- Fila longa: a concorrência é 1, então um vídeo grande segura os seguintes.
- Postgres ou MinIO fora do ar: o job volta para `delayed` a cada 15 s sem gastar tentativa (log `infrastructure unavailable (...); retrying in 15 s without spending an attempt`) até o serviço voltar.

**O que acontece sozinho:** a cada 15 min o sweeper procura vídeos em `processando` com `processing_started_at` mais antigo que `VIDEO_PROCESSING_TIMEOUT_MS` (2 h). Se o job do vídeo está `active`, não mexe. Se está `completed`/`failed` ou não existe, remove o job antigo, atualiza `processing_started_at` e re-enfileira (per `phase-03-videos/TD-08`). Antes do prazo, um vídeo em `processando` há mais de 2 min (`VIDEO_MISSING_JOB_GRACE_MS`) **sem nenhum job** na fila (enqueue perdido com o Valkey fora) é enfileirado na mesma varredura, sem mexer em `processing_started_at` (log `video <id>: processando without a job; enqueued`); um job existente, em qualquer estado, não é tocado por esse caminho. O processamento é idempotente: o worker ignora o job se o vídeo não está em `processando`, e reescreve as mesmas chaves a cada tentativa.

Com o Valkey fora, o `POST /videos/:id/upload/complete` responde `200` em cerca de 3 s (`VIDEO_ENQUEUE_TIMEOUT_MS`) com o vídeo em `processando`, e o sweeper enfileira o job depois que o Valkey volta.

**Como verificar:**

```bash
docker compose ps video-worker
docker compose logs --tail 50 video-worker

# O job do vídeo (o id do job é o id do vídeo)
docker compose exec valkey valkey-cli hgetall streamtube:video-processing:<videoId>
docker compose exec valkey valkey-cli llen streamtube:video-processing:wait
docker compose exec valkey valkey-cli llen streamtube:video-processing:active
```

Se o worker caiu: o container tem `restart: unless-stopped` e o Docker o sobe de novo; se ele foi parado à mão, `docker compose up -d video-worker`. Se o laço de consumo do BullMQ falhar com o processo vivo, o log mostra `video-processing worker stopped with an error; restarting in 5 s` e o worker volta a consumir sozinho. O log deve mostrar `connected, listening on queue "video-processing"` e, para cada job, `video <id>: processing started (attempt N)` e depois `video <id>: processing finished`.

---

## 4. Vídeo em `erro` — `failure_reason`

O motivo fica em `videos.failure_reason` e sai no `GET /videos/:slug`. Não vira código HTTP, exceto `SIZE_MISMATCH`, que é detectado durante o complete.

```bash
docker compose exec db psql -U streamtube -c \
  "select id, slug, failure_reason, updated_at from videos where status = 'erro'"
docker compose logs video-worker | grep 'marked as erro'
```

| failure_reason | Onde acontece | Causa e o que fazer |
|----------------|---------------|---------------------|
| `SIZE_MISMATCH` | API, no complete (`422 UPLOAD_SIZE_MISMATCH`) | O objeto montado no MinIO tem tamanho diferente de `size_bytes` declarado no `POST /videos`. O original é apagado. Refaça o upload declarando o tamanho real do arquivo. |
| `PROBE_FAILED` | Worker, sem retry | O `ffprobe` não conseguiu ler o arquivo: arquivo corrompido, truncado ou que não é vídeo. Log: `marked as erro (PROBE_FAILED)`. Refaça o upload com um arquivo válido. |
| `SIZE_EXCEEDED` | Worker, sem retry | O objeto armazenado passa do teto de 10 GB (10737418240 bytes). O teto é a constante `VIDEO_MAX_SIZE_BYTES` em `src/videos/videos.constants.ts`, fixa pelo requisito e sem variável de ambiente; o banco também a garante pelo CHECK `CHK_videos_declared_size_bytes`. |
| `PROCESSING_TIMEOUT` | Worker, sem retry | O job passou de `VIDEO_PROCESSING_TIMEOUT_MS` (2 h). O consumer aborta o FFmpeg e todas as chamadas ao storage, e o job falha no prazo mesmo que alguma chamada (storage ou banco) fique pendurada sem respeitar o sinal. Arquivo muito grande para o tempo configurado, FFmpeg travado ou storage/banco sem responder. Se o prazo venceu antes de o worker reivindicar o vídeo (banco pendurado), o log mostra `failed (PROCESSING_TIMEOUT) without a claim by this worker` e o vídeo continua `processando` até o sweeper reenfileirar. |
| `RETRIES_EXHAUSTED` | Worker | Falha transitória repetida em todas as `VIDEO_PROCESSING_ATTEMPTS` tentativas (3, backoff exponencial a partir de 10 s). Postgres ou MinIO inalcançáveis (conexão recusada/encerrada, DNS, SQLSTATE `08xxx`/`57P01-03`) não gastam tentativa: o job é adiado 15 s e tentado de novo. Antes da última tentativa o log mostra `attempt N failed (...); will retry`. Veja o `failedReason` do job e os erros anteriores no log do worker. |

**Execução duplicada do mesmo vídeo.** O BullMQ entrega um job pelo menos uma vez: se o lock se perde (job dado como *stalled*) ou há dois workers, o mesmo vídeo pode rodar duas vezes ao mesmo tempo. Cada execução reivindica o vídeo gravando um `processing_token` novo; só a dona do token grava `pronto` ou `erro`. A execução que perdeu a posse registra `lost ownership` / `another run took over` / `not marked as erro (...); the run lost ownership` e não altera a linha — não é erro, a outra execução decide o status. Para ver quem é a dona: `select id, status, processing_token, processing_started_at from videos where id = '<id>'`.

Um vídeo `pronto` com `playback_compatible = false` não é erro: os codecs não tocam no navegador (só H.264 com AAC/MP3/sem áudio), então não há `playback.mp4` e o `/stream` serve o original.

---

## 5. Inspecionar filas e bucket

**Filas (BullMQ no Valkey).** As chaves seguem `<QUEUE_PREFIX>:<fila>:<sufixo>`; no dev o prefixo é `streamtube`. Filas: `video-processing` (jobs `process-video`) e `video-maintenance` (job `sweep-videos`, scheduler `video-sweeper`).

```bash
docker compose exec valkey valkey-cli ping                                   # PONG
docker compose exec valkey valkey-cli --scan --pattern 'streamtube:video-*'
docker compose exec valkey valkey-cli lrange streamtube:video-processing:wait 0 -1
docker compose exec valkey valkey-cli zrange streamtube:video-processing:failed 0 -1
docker compose exec valkey valkey-cli hgetall streamtube:video-processing:<videoId>
docker compose exec valkey valkey-cli hgetall streamtube:video-maintenance:repeat:video-sweeper
```

Jobs concluídos são removidos (`removeOnComplete`); os falhos ficam em `failed` (até 1000). As suítes de teste usam prefixos próprios (`streamtube-it-*`, `streamtube-e2e-*`) e os apagam no `afterAll`. Se sobrar algo de uma execução interrompida: `valkey-cli --scan --pattern 'streamtube-it-*'`.

**Bucket (MinIO).** O container `minio` já traz o alias `local` do `mc`. O console web fica em `http://localhost:9001` (usuário e senha: `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` do `.env`).

```bash
curl -f http://localhost:9000/minio/health/ready                            # 200
docker compose exec minio mc ls local/                                       # buckets
docker compose exec minio mc ls --recursive local/streamtube-videos/videos/<videoId>/
docker compose exec minio mc ls --incomplete --recursive local/streamtube-videos
docker compose exec minio mc stat local/streamtube-videos/videos/<videoId>/original
```

Cada vídeo tem `videos/<videoId>/original`, e depois do processamento `playback.mp4` (só quando compatível) e `thumbnail.jpg`. Buckets de teste: `streamtube-storage-it` (integração) e `streamtube-videos-e2e` (e2e). O bucket é criado pela API/worker no boot se não existir.
