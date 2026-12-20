# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 2/15 completed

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
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.3 — StorageService (S3/MinIO) com presigners interno e público
- **Status:** pending
- **Tests:** pending
- **Observations:** none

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
