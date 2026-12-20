# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 4/15 completed

### SI-03.0 — Linha de base verde
- **Status:** completed
- **Tests:** `migrations.integration-spec.ts` 2 passing (repetível em série). Linha de base registrada em 20/12/2026 no container: `npm test` 23 suítes / 144 testes, exit 0, rodado 2× seguidas com a mesma contagem, terminando sozinho (~5 s, sem `--forceExit`); `npm run test:e2e` 3 suítes / 52 testes, exit 0; `npx tsc --noEmit` exit 0; `npm run lint` / `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` com 0 erros e 0 avisos (antes: 150 erros, 40 avisos). Com `--runInBand --forceExit` as contagens são as mesmas.
- **Observations:**
  - **Handle aberto:** com `--detectOpenHandles` o único handle listado é `CustomGC`, registrado pelo addon nativo `@css-inline/css-inline` (carregado pelo `HandlebarsAdapter` do `@nestjs-modules/mailer`). Não é conexão nem timer dos testes e não segura o processo: com as suítes em série o jest sai sozinho. Nenhum `afterAll` precisou mudar.
  - **`QueryFailedError` tipado:** `pg` 8.20 não traz declarações de tipo e `@types/pg` não está instalado; em vez de importar `DatabaseError` do pacote transitivo `pg-protocol`, `channels.service.ts` usa uma interface local `PgDriverError` (`code`, `detail`) em `QueryFailedError<PgDriverError>` e lê os campos de `driverError` (antes lia as cópias no próprio erro). O teste unitário agora monta o erro do driver com `code`/`detail`.
  - **`IsNull()` no lugar de `null as any`:** em `auth.service.integration-spec.ts` (refresh dentro da janela de tolerância), `revoked_at: null` era descartado em silêncio pelo TypeORM; com `IsNull()` a consulta filtra de verdade os tokens ativos e o teste continua passando.
  - **`auth.service.spec.ts`:** além da tipagem, os blocos `describe` passaram a usar um `createMocks()`/`buildTestModule()` comum com `jest.fn` tipados (resolve `unbound-method`); o bloco de `register` ganhou mocks extras que não usa. Asserções iguais (62 antes e depois) e 27 testes passando.
  - **Novo arquivo:** `test/types/auth-responses.ts` (tipos de resposta usados no e2e de auth). `src/test/mailpit.ts` ganhou interfaces das respostas da API do Mailpit.
  - **Concorrência no banco:** rodar suítes de integração e e2e **ao mesmo tempo** (em dois processos) quebra testes que dividem banco/Mailpit, por exemplo `forgotPassword`. Os scripts serializam dentro de cada comando, mas não entre comandos simultâneos.
  - Fora do escopo: o `nestjs-project/CLAUDE.md` ainda manda `npm test -- --runInBand`, o que agora é redundante, e diz que `test:e2e` "already configured", o que só passou a ser verdade agora. Fica para a documentação (SI-03.14).

### SI-03.1 — Infra: dependências e namespaces de configuração (storage, queue, video)
- **Status:** completed
- **Tests:** `env.validation.integration-spec.ts` 19 passing (4 antigos de `SWAGGER_ENABLED` + 15 novos). Conferido também: `npx tsc --noEmit` exit 0; `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` sem erros nem avisos; `npm run test:e2e` 3 suítes / 52 testes (o `AppModule` sobe com o schema novo).
- **Observations:**
  - **Versões fixadas** (`npm install --save-exact` no container, `package.json` e `package-lock.json`): `bullmq@6.9.0`, `@nestjs/bullmq@12.0.2`, `@aws-sdk/client-s3@3.1194.0`, `@aws-sdk/s3-request-presigner@3.1194.0`, `@aws-sdk/lib-storage@3.1194.0`. O major 12 do `@nestjs/bullmq` declara peer `@nestjs/core ^10 || ^11 || ^12` e `bullmq ^3…^6`; `npm ls` lista as cinco sem erro de peer. O `@nestjs-modules/mailer` já trazia `bullmq` como dependência opcional e agora usa a mesma 6.9.0 (deduped).
  - **Regra cruzada no nível do objeto:** o `.custom` do `Joi.object` só roda quando as chaves passaram na validação individual. Com `VIDEO_PART_SIZE_BYTES = 1048576` o erro vem do `min(5 MiB)` da própria chave; a checagem de 10000 partes é coberta por um teste separado (5 MiB × 10000 + 1 byte). As mensagens citam as chaves envolvidas.
  - **`.env`:** chaves novas acrescentadas com valores de desenvolvimento (`STORAGE_ACCESS_KEY=streamtube`, `STORAGE_SECRET_KEY=streamtube-dev-secret`). O SI-03.2 precisa usar os mesmos valores em `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` (ou ajustar os dois). O container `nestjs-api` não foi reiniciado; o Jest lê o `.env` via `dotenv/config`.
  - Fora do escopo: o `npm install` reporta 106 vulnerabilidades (`npm audit`: 1 low, 77 moderate, 24 high, 4 critical), não avaliadas aqui; fica como tarefa separada de auditoria de dependências.

### SI-03.2 — Infra: MinIO, Valkey e FFmpeg no ambiente Compose
- **Status:** completed
- **Tests:** no tests (Infra). Critérios de aceite conferidos em 20/12/2026: `docker compose ps` com `db`, `mailpit`, `minio` (healthy), `valkey` (healthy) e `nestjs-api` em execução; `docker compose exec valkey valkey-cli ping` → `PONG`; `curl -f http://localhost:9000/minio/health/ready` no host → `200`; `ffprobe -version` e `ffmpeg -version` no `nestjs-api` saem com 0 (FFmpeg 5.1.9, Debian 12); a linha `image:` do `minio` contém `@sha256:`.
- **Observations:**
  - **Digest do MinIO:** `cgr.dev/chainguard/minio@sha256:d55f7d1f66811a6c43e045dcbda56809e1d7517af3e873db801970799a4a30b1`, informado pelo usuário (imagem já baixada); `docker pull`/`docker inspect` não foram rodados aqui. Versão que subiu: `RELEASE.2026-12-14T00-10-59Z`.
  - **Credenciais do MinIO sem chaves novas:** em vez de criar `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` no `.env`, o `compose.yaml` interpola `${STORAGE_ACCESS_KEY:?…}`/`${STORAGE_SECRET_KEY:?…}` — os dois lados ficam sempre iguais e o Compose falha com mensagem clara se faltarem. Por isso `.env.example` e `.env` não ganharam chaves.
  - **Healthcheck do MinIO:** a imagem não tem `curl`/`wget`; usa `mc ready local` com `MC_HOST_local=http://<STORAGE_ACCESS_KEY>:<STORAGE_SECRET_KEY>@localhost:9000` no environment do serviço. Assim `nestjs-api` depende de `minio` com `service_healthy` (não precisou do fallback `service_started`).
  - **Volume nomeado:** `minio-data:/data` funcionou com o usuário padrão da imagem (65532), sem erro de permissão; não foi preciso `user:` explícito.
  - **`.env.example` corrigido:** `MAIL_FROM="StreamTube" <noreply@streamtube.com>` quebrava a leitura do `.env` pelo Compose (`unexpected character`) agora que o `compose.yaml` interpola variáveis; passou a `MAIL_FROM=noreply@streamtube.com`, como já recomenda o `nestjs-project/CLAUDE.md`. O `.env` local já estava assim.
  - **Portas:** o `compose.yaml` publica as portas padrão (`6379`, `9000`, `9001`). Nesta máquina um override local fora do repositório (via `COMPOSE_FILE`) publica `valkey` em `16379` e `db` em `5434`, porque 6379/5432 do host estão ocupadas por outros projetos.
  - **Imagem reconstruída:** `docker compose build nestjs-api` + `docker compose up -d` (sem `down`); `db` e `mailpit` não foram recriados.
  - Fora do escopo: o `nestjs-project/CLAUDE.md` ainda lista só `nestjs-api` e `db` em "Services" e só o `pg_isready` na verificação do ambiente; incluir `minio`, `valkey` e as verificações deles fica para a documentação (SI-03.14).

### SI-03.3 — StorageService (S3/MinIO) com presigners interno e público
- **Status:** completed
- **Tests:** 14 passing — `storage.module.spec.ts` 1 + `storage.service.integration-spec.ts` 13 (MinIO real do Compose), rodados 2× seguidas com o mesmo resultado e terminando sozinhos sem `--forceExit`. Conferido também: `npx tsc --noEmit` exit 0; `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` sem erros nem avisos.
- **Observations:**
  - **MinIO e `ListMultipartUploads`:** o MinIO só aplica `Prefix` quando ele é a chave exata do objeto; com prefixo parcial (`videos/`) a resposta vem vazia, e sem prefixo lista tudo (conferido direto no container). `listMultipartUploads(prefix)` mantém a assinatura do plano, mas lista sem `Prefix` e filtra por `key.startsWith(prefix)` no serviço. Um teste a mais prova que uploads fora do prefixo ficam de fora. O sweeper (SI-03.11) usa esse método sem mudança.
  - **Checksums do SDK:** os dois `S3Client` usam `requestChecksumCalculation`/`responseChecksumValidation: 'WHEN_REQUIRED'`, para que as URLs pré-assinadas não levem parâmetros de checksum que o cliente do navegador não teria como enviar. Não está no plano; é ajuste de configuração do cliente.
  - **`Content-Length` assinado:** confirmado contra o MinIO — `PUT` com corpo de tamanho diferente do assinado volta `4xx` e a parte não aparece em `listParts` (era o ponto que o `library-refs.md` pedia para provar).
  - **Escopo do módulo:** `StorageModule` importa `ConfigModule.forFeature(storageConfig)` e **não** foi registrado no `AppModule`; quem o importa é o `VideosModule` (SI-03.6) e o `WorkerModule` (SI-03.10). Constantes do bootstrap (10 tentativas, 1 s) e o `partSize` de 64 MiB ficam em `storage.constants.ts`.
  - **Erros de storage sem tradução:** `headObject` de chave inexistente propaga o `S3ServiceException` 404 do SDK; a conversão em exceção de domínio fica para quem chama (SI-03.6/SI-03.12).
  - **Dados de teste no MinIO:** a integração usa o bucket `streamtube-storage-it` (criado pelo próprio bootstrap e mantido entre execuções), com chaves sob `it-storage/<uuid>/` apagadas e multiparts abortados no `afterAll`; o teste de bootstrap cria um bucket `streamtube-it-<uuid>` e o remove no fim. O bucket de desenvolvimento `streamtube-videos` não é tocado.

### SI-03.4 — Entidade Video e migration
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.5 — Fila BullMQ e produtor de processamento
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.6 — Orquestração do upload no VideosService
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.7 — Endpoints de upload e leitura do vídeo
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.8 — Wrapper tipado de FFmpeg/ffprobe
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.9 — Política de processamento do vídeo (VideoProcessingService)
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.10 — Worker de processamento (consumer, entrypoint e container)
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.11 — Varredura periódica (uploads parados e processamento travado)
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.12 — Entrega de mídia: streaming, download e thumbnail
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.13 — E2E do fluxo completo contra a infraestrutura do Compose
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.14 — Documentação do ambiente de vídeo
- **Status:** pending
- **Tests:** pending
- **Observations:** none
