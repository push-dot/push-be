<h1 align="center">Push BE</h1>

<p align="center">
  <strong>Push의 API. 게이트웨이 Worker, 코어 Worker, VPS의 Python AI 두 서비스(push-bot, push-agent)</strong>
</p>

<p align="center">
  Node 22 · TypeScript 7 · Wrangler 4 · Python 3.12+ · FastAPI · LangGraph · Postgres 16 · pgvector · Redis
</p>

---

**push-be**는 Push 클라이언트가 호출하는 `/api/v1`이다. 공개 입구는 Cloudflare Worker `push-be`다. 인증과 CRUD는 Worker `push-be-core`가 맡고, AI 실행은 VPS의 Python 서비스 둘이 맡는다. `push-bot`은 앱의 봇과 개인 채팅을, `push-agent`는 웹의 기업 에이전트를 실행한다. 운영 DB는 Neon이다. 로컬 DB는 pgvector Postgres 16이다.

채팅을 큐에 넣는 요청은 `202`와 작업 id를 바로 돌려준다. 개인 이력서 워크플로는 `app/harness/personal/resume`의 LangGraph가 `mode_select` → `intake` → `analyze` → `strategy` → `craft` → `review` → `publish` → `present` 순으로 가고, 게이트에서 사용자 입력을 기다린다. 기업 대화는 `app/harness/employer`다. 두 하네스 id는 `app/harness/registry.py`의 `personal`, `employer`다. 토큰과 상태 이벤트는 `chat_events`에 남고, 게이트웨이 SSE가 그 행을 다시 보낸다.

스트림 이벤트는 v3다. 기존 이벤트에 `think`(단계에 걸린 초), `plan`, `paper`, 패널, 품질 게이트, 읽기 실패 이벤트를 더했고, 모두 선택 필드라 예전 클라이언트는 모르는 `type`을 버린다. 모델의 추론 토큰은 보내지 않고, 그래프가 이미 파싱한 단계 출력만 쓴다.

## 아키텍처

```
클라이언트
    │  HTTPS /api/v1
    ▼
gateway Worker `push-be`          npm 패키지 push-be-front
    ├─ 아래 「게이트웨이가 직접 답하는 경로」
    ├─ ownerOf → core  ──서비스 바인딩 CORE──►  push-be-core  ──Neon HTTP──►  Postgres
    └─ ownerOf → python ── AI_ORIGIN (x-push-ai-secret) ──►  VPS
         회사 대화는 AGENT_ORIGIN ──────────────────────────►   ├─ push-bot   (SERVE_API=1, 개인 하네스, q:chat*·q:document)
                                                              ├─ push-agent (SERVE_API=1, 기업 하네스, q:agent*)
                                                              ├─ dispatcher (:8091, outbox → Redis)
                                                              ├─ ingest-worker
                                                              ├─ notify-worker (Expo 푸시)
                                                              ├─ redis
                                                              └─ embed (TEI). rerank는 compose 프로파일
```

`/internal`과 소유가 애매한 경로는 게이트웨이가 404로 막는다. 공개 계약은 `packages/contracts/openapi.json`이다. 경로마다 `x-owner`가 `gateway`, `core`, `ai` 중 하나다. 스펙 소스는 `packages/contracts/spec/*.ts`이고, `npm run contracts`가 `openapi.json`과 `src/schema.ts`를 다시 만든다. gateway·core·ai 테스트가 실제 라우트와 스펙이 어긋나면 실패한다.

봇의 대화는 서버 안에서만 대화 행으로 저장한다. 그 행의 id로 `/api/v1/conversations/:id` 아래 경로를 부르면 게이트웨이가 404로 답하고, UUID가 아닌 id는 400으로 답한다. 대화 목록에도 나오지 않는다.

게이트웨이가 직접 답하는 경로 (`services/gateway/src/handler.ts`):

| 메서드와 경로 | 내용 |
| --- | --- |
| `GET /healthz`, `GET /api/v1/healthz` | 건강 확인 |
| `GET /api/v1/auth/me` | 액세스 토큰으로 사용자. 인증 캐시가 있다 |
| `GET /api/v1/conversations` | 대화 목록 |
| `GET /api/v1/conversations/:id/messages` | 메시지 목록 |
| `GET /api/v1/conversations/:id/messages/stream/active` | `chat_events`를 SSE로 재생 |
| `POST /api/v1/conversations/:id/messages/stream` | 코어에 202를 받은 뒤 게이트웨이가 SSE를 연다 |
| `POST /api/v1/conversations/:id/stream/cancel` | 스트림 취소 |
| `POST /api/v1/bots/:id/messages/stream` | 봇에게 보낸다. 코어에 202를 받은 뒤 게이트웨이가 SSE를 연다. `:id`는 봇 id 또는 `push` |
| `GET /api/v1/bots/:id/stream` | 봇의 실행 중인 작업을 `after` 뒤부터 SSE로 재생. 실행 중인 작업이 없으면 204 |
| `POST /api/v1/bots/:id/stream/cancel` | 봇의 실행 취소. `resumable`을 돌려준다 |
| `GET /api/v1/ai/models` | 모델 카탈로그 |
| `GET /api/v1/integrations/job-sites` | 채용 사이트 체크리스트 |
| `OPTIONS` | CORS |

서류와 업로드 (`services/core-api`):

| 메서드와 경로 | 내용 |
| --- | --- |
| `POST /api/v1/documents/:id/restore` | 보관된 서류를 되돌린다. `finalizedVersionId`가 있으면 `FINALIZED`, 없으면 `DRAFT`. `revision`은 1 증가하고 검색 색인을 다시 넣는다. 없거나 이미 지워졌거나 내 서류가 아니면 404. `expectedRevision`이 다르면 409. 보관 중이 아니면 200으로 그대로 둔다 |
| `GET /api/v1/documents?archived=1` | 내가 최근 30일 안에 보관한 서류. `updatedAt`이 최근인 순. 각 항목에 `archivedAt`과 `purgeAt`(보관 시각 + 30일)이 붙는다 |
| `DELETE /api/v1/sources/:id` | 경력 근거가 가리키면 409 `INVALID_TRANSITION`. `details.reason`은 `REFERENCED_BY_EVIDENCE`이고 `details.evidenceCount`는 그 근거 수다 |

앱의 자료 (`services/core-api/src/routes/materials.ts`). 종류마다 목록, 검색, 만든 봇, 삭제 규칙이 표 한 곳(`KINDS`)에 있다:

| 메서드와 경로 | 내용 |
| --- | --- |
| `GET /api/v1/materials` | 서류(파일과 Push 서류), 북마크, 링크. 섹션마다 개수를 함께 준다. `tab=all`은 4, 3, 3개 미리보기이고 다른 탭은 커서로 넘긴다. `q`는 이름을 대소문자 없이 찾는다. `bot`(봇 id 또는 `push`)은 그 봇이 만들었거나 그 봇 채팅에 첨부된 자료만 남기고, `GET /api/v1/bots/:id`의 `materialCount`와 같은 수를 센다 |
| `GET /api/v1/materials/:kind/:id` | 자료 하나. `usedBy`는 만든 봇, 그다음 그 자료를 첨부한 채팅의 봇을 최근 순으로 |
| `DELETE /api/v1/materials/:kind/:id` | 삭제한 자료는 30일 보관한 뒤 지운다. 서류는 보관, 링크는 `deleted_at`, 파일과 북마크는 `material_bin`으로 간다. 경력 근거가 가리키는 파일은 409 `INVALID_TRANSITION` |
| `POST /api/v1/materials/:kind/:id/restore` | 삭제를 되돌린다. 파일과 서류는 검색 색인을 다시 넣는다. 이미 지워졌으면 404 |

push-bot 입장 (`services/core-api/src/routes/bot-access.ts`). 입장 권한은 계정과 따로 있고 Push 앱은 이 권한을 보지 않는다:

| 메서드와 경로 | 내용 |
| --- | --- |
| `GET /api/v1/me/bot-access` | 내 입장 상태. `status`는 `NONE`, `WAITLISTED`, `ADMITTED`이고 `invitesLeft`는 남은 초대 수다 |
| `POST /api/v1/me/bot-access` | 입장 신청. 전화번호 인증이 없으면 403 `PHONE_REQUIRED`. `BOT_STAFF_PHONES`의 번호와 심사 번호는 바로 입장한다. 그 밖에는 선착순 200자리가 남아 있으면 입장하고, 없으면 대기명단에 오른다. 동시에 요청해도 200자리를 넘지 않는다 |
| `GET /api/v1/me/bot-access/invites` | 내가 만든 초대 링크 |
| `POST /api/v1/me/bot-access/invites` | 초대 링크 하나를 만든다. 입장한 계정마다 2개. 링크는 `pushbot://invite/<code>`이고 한 번만 쓴다 |
| `POST /api/v1/me/bot-access/redeem` | 초대 코드로 입장한다. 쓴 코드는 409 `INVITE_USED`, 없는 코드는 404 |

push-bot은 모든 요청에 `X-Client-App: push-bot`을 보낸다. 이 헤더가 있는 `/api/v1/bots` 요청은 입장하지 않은 계정이면 403 `BOT_ACCESS_REQUIRED`다. core, Python, 게이트웨이 중 어디가 답하는 경로든 게이트웨이(`services/gateway/src/routes/bot-access.ts`)가 먼저 검사한다. 헤더가 없는 Push 앱 요청은 검사하지 않는다. 심사용 로그인은 `APP_ENV=production`일 때만 켜진다. `BOT_REVIEW_PHONE` 번호 하나만 `BOT_REVIEW_CODE`로 로그인하고, 그 번호에는 문자를 보내지 않는다.

그 밖의 분기는 `services/gateway/src/routes/owner.ts`의 `ownerOf`다. Python으로 가는 예는 근거 가져오기, 공고·문서·면접·프로젝트의 AI 실행, `operations`, 승인 결정, 대화 공유와 아티팩트다. 인증, 대화 쓰기, 결제, 공고·지원·회사·소셜·프로필, 문서 enqueue, `GET /api/v1/ai/jobs/:id`는 코어다.

코어가 채팅을 넣을 때는 `chat_jobs`에 쓴다. 그 밖의 AI 작업은 `ai_jobs`와 `outbox`에 쓴다. `QUEUE_BACKEND=redis`이면 디스패처가 outbox를 Redis Streams로 넘긴다. 스트림은 `q:chat:priority`, `q:chat`, `q:agent:priority`, `q:agent`, `q:document`, `q:ingest`, `q:notify`다. fit 작업도 `q:document`를 쓴다. 개인 채팅(`chat`)은 `q:chat*`로 가서 `push-bot`이 읽고, 기업 턴(`employer_ai`)은 `q:agent*`로 가서 `push-agent`가 읽는다. 다른 서비스의 턴을 받은 워커는 그 턴을 제 스트림으로 넘긴다. `QUEUE_BACKEND=postgres`이면 프로세스 안 채팅 폴러가 `chat_jobs`를 가져간다. `push-bot`의 폴러는 회사가 없는 대화의 작업만, `push-agent`의 폴러는 회사 대화의 작업만 가져간다. 그 폴러는 `CHAT_EXECUTOR=external`이거나 큐가 redis이면 켜지지 않는다 (`services/ai/src/app/jobs.py`).

근거 검색은 `app/rag`다. 임베딩 차원은 1024이고, 제공자는 `EMBEDDING_PROVIDER`다. `tei`면 TEI 컨테이너, 그 외 API 모드면 OpenAI 호환 `/embeddings`다. 재정렬 기본은 유사도이고, `RERANK_PROVIDER=tei`일 때만 TEI rerank를 쓴다. rerank 서비스는 compose 프로파일 `rerank`다.

`app/graphs/`에는 `resume_prompt.py`가 있다. 채팅 그래프는 `app/harness/`에 있다.

## 기술 스택

| 영역 | 버전·선택 |
| --- | --- |
| Node | CI와 로컬 권장은 22 |
| TypeScript | gateway·core 7.0.2 |
| Wrangler | 4.158.0 |
| Neon 드라이버 | `@neondatabase/serverless` 1.2.0 |
| Python | `requires-python >= 3.12`. Docker 이미지는 3.15.0. CI 테스트 매트릭스는 3.12와 3.15 |
| 패키지 | uv. 잠금 파일 `services/ai/uv.lock`. CI의 setup-uv는 10.3.3 |
| HTTP | FastAPI, pydantic, uvicorn(`local` extra) |
| 그래프 | langgraph, langgraph-checkpoint-postgres (`local` extra) |
| DB 드라이버 | asyncpg, psycopg (`local` extra). 마이그레이션 extra는 asyncpg와 websockets |
| 큐 | redis 클라이언트. 운영 브로커 이미지는 `infra/vps/compose.yaml`의 Redis |
| RAG | llama-index-core, llama-index-vector-stores-postgres (`local` extra) |
| 문서 | ReportLab, opendataloader-pdf, pypdf. 브라우저 추출은 Playwright |
| 로컬 Postgres | `pgvector/pgvector:pg16`, 호스트 5434 |
| CI test-ai Postgres | `postgres:16` (pgvector 없음). `test-db`는 pgvector pg16 |
| 운영 DB | Neon. VPS compose는 Postgres 컨테이너를 띄우지 않는다 |

Python extra는 `local`(uvicorn, asyncpg, 브라우저, PDF, llama-index), `test`(pytest, fakeredis), `migrate`(asyncpg, websockets)이다. 린트 그룹은 ruff와 mypy다.

## 구조

```
services/gateway/       Worker push-be. npm 패키지 push-be-front
services/core-api/      Worker push-be-core. 크론 15 * * * *
services/ai/            Python AI. 서비스 둘과 공용 패키지 하나, scripts/migrate.py
  src/app/              공용 패키지: 엔진, 도메인, 큐, 라우터, 개인 하네스
    api/                라우터
    harness/            LangGraph 엔진과 개인(personal) 하네스
    workers/            dispatcher, ingest, notify, 공용 워커 실행기
  src/push_bot/         push-bot: 앱의 봇. main(API), worker(q:chat*, q:document)
  src/push_agent/       push-agent: 웹의 기업 에이전트. harness(기업 흐름), main, worker(q:agent*)
  src/app/rag/          검색
  src/app/ingest/       페이지·파일 파싱
services/sms-api/       VPS 문자 발송. core 요청을 받아 SENS로 보낸다. 표준 라이브러리만
packages/contracts/     OpenAPI 스펙과 생성 타입
db/migrations/          0001_init.sql … 0056_materials.sql
db/tests/               schema_checks.sql
infra/docker-compose.yml
infra/vps/              운영 compose, Traefik, env.example, 배포 스크립트
```

Python이 `/api/v1`에 올리는 라우터는 `evidence`, `jobs`, `applications`, `documents`, `projects`, `interviews`, `conversations`, `approvals`, `operations`, `ai`다. `internal` 라우터는 접두사 없이 붙는다. `GET /healthz`와 `GET /api/v1/healthz`도 앱에 있다.

## 로컬 실행

게이트웨이와 코어는 Neon HTTP 드라이버라 로컬 compose의 Postgres에 붙지 않는다. compose는 Postgres와 AI uvicorn 둘(`push-bot` 8080, `push-agent` 8081)만 띄운다. 게이트웨이 주석은 `cd services/gateway && npx wrangler dev`다. 노트북의 uvicorn은 게이트웨이를 거치지 않고 8080으로 직접 호출한다.

```bash
docker compose -f infra/docker-compose.yml up -d --build
```

호스트 5434의 DB 이름·사용자·비밀번호는 compose 파일의 `POSTGRES_*`다. AI 컨테이너는 `RUN_MIGRATIONS=1`, `DB_DRIVER=asyncpg`, `PG_TRANSPORT=tcp`, `APP_ENV=development`로 기동하고 `../db`를 `/db`에 읽기 전용으로 마운트한다. Redis와 워커 프로세스는 이 파일에 없다. `QUEUE_BACKEND`를 비우면 Python 기본값은 `postgres`라서 uvicorn 프로세스가 채팅 폴러를 돌린다.

AI만 호스트에서 띄울 때:

```bash
cd services/ai
uv sync --locked --extra local --extra test
# 저장소 루트 .env.example 을 .env 로 복사한 뒤 DATABASE_URL 을 로컬 Postgres에 맞춘다
uv run python scripts/migrate.py
PYTHONPATH=src uv run uvicorn push_bot.main:app --port 8080
# 기업 에이전트도 볼 때는 다른 터미널에서
PYTHONPATH=src uv run uvicorn push_agent.main:app --port 8081
```

```bash
cd services/gateway && npx wrangler dev
cd services/core-api && npx wrangler dev
```

`AI_ORIGIN`(push-bot)이 비어 있으면 게이트웨이의 AI 경로는 500 `NOT_CONFIGURED`다. 오리진은 `https`여야 한다. `AGENT_ORIGIN`(push-agent)이 있으면 게이트웨이는 회사 대화의 AI 경로(`/conversations/:id/turns`, `artifacts`, `share`)를 그쪽으로 보낸다. 비어 있으면 `AI_ORIGIN`으로 보낸다.

## 환경 변수

값은 적지 않는다. 예시 파일은 저장소 루트 `.env.example`과 `infra/vps/env.example`이다. `.env.example`의 `LLM_STREAM`, `CF_ACCOUNT_ID`, `CF_API_TOKEN`은 `services/ai/src`가 읽지 않는다.

### gateway (`FrontEnv`)

`AGENT_ORIGIN`, `APP_ENV`, `AUTH_CACHE_TTL`, `AI_ORIGIN`, `AI_SHARED_SECRET`, `DATABASE_URL`, `DEV_AUTH_TOKEN`, `DEV_USER_ID`, `INTERNAL_API_SECRET`, `JOB_SITES_CACHE_TTL`, `MANAGED_AI`, `MODEL_CACHE_TTL`, `SSE_MAX_POLLS`

`MANAGED_AI`, 캐시 TTL, `SSE_MAX_POLLS`는 `services/gateway/wrangler.jsonc`의 vars다. `DATABASE_URL`과 시크릿은 Worker 시크릿으로 둔다.

### core (`CoreEnv`)

`AGENT_ORIGIN`, `AI_ORIGIN`, `AI_SHARED_SECRET`, `APP_ENV`, `APP_WEB_ORIGIN`, `APPLE_BOT_BUNDLE_ID`, `APPLE_BUNDLE_ID`, `APPLE_CLIENT_ID`, `APPLE_IAP_KEY`, `APPLE_IAP_KEY_ID`, `APPLE_ISSUER_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_TEAM_ID`, `BOT_REVIEW_CODE`, `BOT_REVIEW_PHONE`, `BOT_STAFF_PHONES`, `DATABASE_URL`, `DEV_AUTH_TOKEN`, `DEV_USER_ID`, `DISPATCH_ORIGIN`, `DISPATCH_SECRET`, `EXPO_ACCESS_TOKEN`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_GMAIL_BETA_ENABLED`, `GOOGLE_OIDC_AUDIENCE`, `GOOGLE_OIDC_EMAIL`, `GOOGLE_PLAY_KEY`, `GOOGLE_PLAY_PACKAGE`, `IAP_BOT_PRODUCT_PRO`, `IAP_BOT_PRODUCT_TOPUP`, `IAP_BOT_PRODUCT_ULTRA`, `IAP_PRODUCT_PRO`, `IAP_PRODUCT_TOPUP`, `IAP_PRODUCT_ULTRA`, `IAP_TOPUP_CREDITS`, `INTERNAL_API_SECRET`, `INTERNAL_JOB_TOKEN`, `MAIL_FROM`, `MANAGED_AI`, `NTS_SERVICE_KEY`, `OAUTH_REDIRECT_ORIGINS`, `PHONE_CODE_COOLDOWN_SEC`, `PHONE_CODE_MAX_ATTEMPTS`, `PHONE_CODE_TTL_SEC`, `PHONE_SMS_MODE`, `QUEUE_BACKEND`, `RESEND_API_KEY`, `SMS_API_ORIGIN`, `STRIPE_PORTAL_RETURN_URL`, `STRIPE_PRICE_EMPLOYER_BASIC`, `STRIPE_PRICE_EMPLOYER_PRO`, `STRIPE_PRICE_EMPLOYER_ULTRA`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_TOPUP`, `STRIPE_PRICE_ULTRA`, `STRIPE_RETURN_ORIGINS`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TOKEN_ENCRYPTION_KEY`

`EMAIL`은 문자 환경 변수가 아니라 선택 Cloudflare Email 바인딩이다. 휴대폰 인증 문자는 core가 직접 보내지 않는다. `SMS_API_ORIGIN`과 `DISPATCH_SECRET`이 있으면 VPS의 `sms-api`(`SMS_API_ORIGIN/sms-api/send`)에 번호와 문구를 보내고, `sms-api`가 네이버 클라우드 SENS로 보낸다. NCP 서브 계정 키를 VPS IP에서만 쓰도록 묶었으므로 `SENS_ACCESS_KEY`, `SENS_SECRET_KEY`, `SENS_SERVICE_ID`, `SMS_FROM`은 VPS에만 있고 Worker에는 없다. SENS는 `+82` 번호만 보낸다. `sms-api`가 실패하거나 8초 안에 답하지 않으면 저장한 인증 코드를 지우고 503 `NOT_CONFIGURED`를 준다. `SMS_API_ORIGIN`이 없으면 `APP_ENV=development`이고 `PHONE_SMS_MODE=log`일 때만 Worker 로그에 인증번호를 찍고, 그 밖에는 `POST /auth/phone/send`가 503 `NOT_CONFIGURED`를 준다. `SMS_API_ORIGIN`은 `services/core-api/wrangler.jsonc`의 vars다. 지금은 테스트 서버(`env.staging`)에만 있다. 운영은 넣기 전까지 문자를 보내지 않는다. `QUEUE_BACKEND`와 `DISPATCH_ORIGIN`의 운영 기본은 `services/core-api/wrangler.jsonc`의 vars다. 메일 발신 주소 `MAIL_FROM`도 GitHub 변수에서 읽어 core Worker 시크릿으로 넣는다. 비어 있으면 Resend가 422로 거절해 가입·재설정·초대 메일이 나가지 않는다.

### Python·VPS

`load_config`와 워커가 읽는 이름:

`ADMIN_TOKEN`, `AI_BASE_URL`, `AI_SHARED_SECRET`, `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO`, `APP_ENV`, `BLOB_STORE`, `CHAT_EXECUTOR`, `CHECKPOINTER`, `CHECKPOINTER_POOL_MAX_SIZE`, `CORE_ORIGIN`, `DATABASE_URL`, `DB_DRIVER`, `DB_POOL_MAX_SIZE`, `DB_POOL_MIN_SIZE`, `DEV_AUTH_TOKEN`, `DEV_USER_ID`, `DISCORD_ALERT_WEBHOOK_URL`, `DISPATCH_PORT`, `DISPATCH_SECRET`, `EMBEDDING_API_BASE_URL`, `EMBEDDING_API_KEY`, `EMBEDDING_API_MODEL`, `EMBEDDING_PROVIDER`, `EXPERIMENTS`, `EXPO_ACCESS_TOKEN`, `GOOGLE_GMAIL_BETA_ENABLED`, `INTERNAL_API_SECRET`, `INTERNAL_JOB_TOKEN`, `LISTEN_ADDR`, `MAIL_FROM`, `MODEL_EMPLOYER_ULTRA`, `MODEL_FREE`, `MODEL_PRO`, `MODEL_ULTRA`, `NEON_STORAGE_LIMIT_BYTES`, `OPENROUTER_API_KEY`, `PGDATABASE`, `PGHOST`, `PGPASSWORD`, `PGPORT`, `PGUSER`, `PG_TRANSPORT`, `PLAYWRIGHT_NO_SANDBOX`, `PORT`, `PUSH_RESUME_DIR`, `QUEUE_BACKEND`, `QUEUE_CONCURRENCY`, `QUEUE_CONSUMER`, `QUEUE_GROUP`, `REDIS_URL`, `RERANK_PROVIDER`, `RESEND_API_KEY`, `RUN_MIGRATIONS`, `SERVE_API`, `STORAGE_DIR`, `TEI_EMBED_MODEL`, `TEI_EMBED_URL`, `TEI_RERANK_URL`

큐 시간 한도: `HEARTBEAT_LIMIT_CHAT_S`, `HEARTBEAT_LIMIT_EMPLOYER_AI_S`, `HEARTBEAT_LIMIT_DOCUMENT_S`, `HEARTBEAT_LIMIT_FIT_S`, `HEARTBEAT_LIMIT_INGEST_S`, `HEARTBEAT_LIMIT_NOTIFY_S`, `JOB_DEADLINE_CHAT_S`, `JOB_DEADLINE_EMPLOYER_AI_S`, `JOB_DEADLINE_DOCUMENT_S`, `JOB_DEADLINE_FIT_S`, `JOB_DEADLINE_INGEST_S`, `JOB_DEADLINE_NOTIFY_S`, `VISIBILITY_Q_CHAT_PRIORITY_S`, `VISIBILITY_Q_CHAT_S`, `VISIBILITY_Q_AGENT_PRIORITY_S`, `VISIBILITY_Q_AGENT_S`, `VISIBILITY_Q_DOCUMENT_S`, `VISIBILITY_Q_INGEST_S`, `VISIBILITY_Q_NOTIFY_S`

VPS compose가 환경으로 만드는 이름: `AI_HOST`(push-bot), `AGENT_HOST`(push-agent, 선택), `DISPATCH_HOST`, `REDIS_PASSWORD`, `AI_WORKER_CONCURRENCY`(`QUEUE_CONCURRENCY`로 들어가고 push-bot의 `DB_POOL_MAX_SIZE` 기본값도 된다), `AGENT_WORKER_CONCURRENCY`(push-agent의 `QUEUE_CONCURRENCY`와 `DB_POOL_MAX_SIZE`), `INGEST_WORKER_CONCURRENCY`(ingest의 `QUEUE_CONCURRENCY`). Redis 컨테이너의 `REDISCLI_AUTH`는 `REDIS_PASSWORD`와 같다.

운영 compose는 Hostinger VPS에서 `DB_DRIVER=asyncpg`, `PG_TRANSPORT=tcp`로 Neon에 TCP 접속하고, `CHAT_EXECUTOR=local`, `BLOB_STORE=db`, `CHECKPOINTER=postgres`, `RUN_MIGRATIONS=0`, `QUEUE_BACKEND` 기본 `redis`를 넣는다. DB는 Neon이고 VPS `DATABASE_URL`은 **풀러 호스트(`-pooler`)** 를 쓰는 것이 좋다. push-bot·push-agent·ingest-worker·dispatcher 등 여러 컨테이너가 각각 asyncpg 풀(기본 상한 `DB_POOL_MAX_SIZE=10`)과 checkpointer 풀(기본 `CHECKPOINTER_POOL_MAX_SIZE=4`)을 연다. 풀러 없이 direct 엔드포인트만 쓰면 compute `max_connections` 한도를 금방 쓴다. `DB_POOL_MAX_SIZE`를 올릴 때는 반드시 풀러 URL을 확인한다. `push-be-core`는 Cloudflare Workers에서 Neon `pgproto` **요청당 한 연결**(ContextVar)이라 이 풀 env와 무관하다. 절차와 한도는 `infra/vps/README.md`에 있다.

### GitHub Actions 배포

배포 job이 비어 있으면 실패하는 이름: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `VPS_HOST`, `VPS_SSH_KEY`, `VPS_SSH_HOST_KEY`, `DATABASE_URL`, `REDIS_PASSWORD`, `AI_SHARED_SECRET`, `INTERNAL_API_SECRET`, `INTERNAL_JOB_TOKEN`, `DISPATCH_SECRET`, `ADMIN_TOKEN`, `TOKEN_ENCRYPTION_KEY`, `OPENROUTER_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `GOOGLE_CLIENT_SECRET`, `GH_OAUTH_CLIENT_SECRET`, `AI_HOST`, `DISPATCH_HOST`, `CORE_ORIGIN`, `GOOGLE_CLIENT_ID`, `GH_OAUTH_CLIENT_ID`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_ULTRA`

`GH_OAUTH_CLIENT_ID`는 코어에서 `GITHUB_CLIENT_ID`로, `GH_OAUTH_CLIENT_SECRET`은 `GITHUB_CLIENT_SECRET`으로 들어간다.

배포가 값이 있을 때만 `.env`에 쓰는 추가 이름: `EMBEDDING_API_KEY`, `RESEND_API_KEY`, `DISCORD_ALERT_WEBHOOK_URL`, `EXPO_ACCESS_TOKEN`, `QUEUE_BACKEND`, `EMBEDDING_PROVIDER`, `EMBEDDING_API_MODEL`, `RERANK_PROVIDER`, `AI_BASE_URL`, `NEON_STORAGE_LIMIT_BYTES`, `ALERT_EMAIL_TO`, `ALERT_EMAIL_FROM`, `AI_WORKER_CONCURRENCY`, `INGEST_WORKER_CONCURRENCY`

브랜치 변수 `DEPLOY_BRANCH`가 비어 있으면 배포 브랜치는 `main`이다. 마이그레이션 워크플로는 시크릿 `DATABASE_URL`과 입력 `transport`(`tcp` 또는 `websocket`)를 쓴다.

## 테스트

```bash
npm ci
npm test          # push-be-front, push-be-core. node --test
npm run typecheck
npm run contracts

cd services/ai
uv sync --locked --extra test
uv run python -m pytest

# CI와 같이 커버리지까지
uv run python -m pytest --cov=app --cov-report=term

# ruff, mypy. CI lint-ai는 continue-on-error
uv sync --locked --extra local --extra test --group lint
uv run ruff check .
uv run ruff format --check .
uv run mypy
```

커버리지 스크립트는 `npm run test:coverage -w push-be-front`와 `npm run test:coverage -w push-be-core`다.

DB 검사는 마이그레이션 뒤에 `db/tests/schema_checks.sql`을 실행한다. VPS compose 검사는 `infra/vps/test/run.sh`다.

## 배포

`.github/workflows/ci.yml`

| job | 언제 | 내용 |
| --- | --- | --- |
| `changes` | PR, `develop`·`main` push | 경로 필터 |
| `test-ai` | ai 또는 vps 경로 | pytest, Python 3.12·3.15, Postgres 16 |
| `lint-ai` | ai 경로 | ruff, mypy. 실패해도 job은 넘어간다 |
| `test-gateway` | gateway 경로 | `push-be-front` 테스트·타입체크 |
| `test-core` | core 경로 | `push-be-core` |
| `test-db` | db 경로, 또는 core·gateway·ai가 바뀐 경우 | `migrate.py` 후 `schema_checks.sql` |
| `bundle-core`, `bundle-gateway` | 해당 경로 | `wrangler deploy --dry-run` |
| `test-vps` | vps 경로 또는 배포 | `infra/vps/test/run.sh` |
| `test-vps-logs` | vps 경로 | `infra/vps/test/real-logrotate.sh`. PR이면 base의 `harden.sh`도 먼저 검사한다 |
| `deploy` | `develop` push(스테이징) 또는 `DEPLOY_BRANCH`(기본 `main`) push이고, 필요한 테스트가 성공일 때 | 아래 「배포 대상」 |

배포 명령은 워크플로와 같다.

```bash
# services/core-api 와 services/gateway 에서. AI_HOST, AGENT_HOST 는 저장소 변수
npx wrangler deploy --var AI_ORIGIN:https://${AI_HOST} --var AGENT_ORIGIN:https://${AGENT_HOST}
```

`AGENT_HOST`가 비어 있으면 워크플로는 `AGENT_ORIGIN`을 넘기지 않는다.

그 다음 각 디렉터리에서 `npx wrangler secret bulk`로 시크릿을 넣는다. 빈 값은 빼고, 이미 있는 시크릿은 유지한다. VPS는 `/opt/push-be/.env`를 다시 쓰고 `infra/vps/compose.yaml`로 올린다. 배포 뒤 `https://<AI_HOST>/healthz`, `https://<DISPATCH_HOST>/healthz`, 그리고 `AGENT_HOST`가 있으면 `https://<AGENT_HOST>/healthz`가 200인지 확인한다.

Python Worker `push-be-python`은 배포하지 않는다. 게이트웨이 `workers_dev`는 켜져 있고, 코어 `workers_dev`는 꺼져 있다. 코어 크론은 `15 * * * *`이다. 게이트웨이 크론 목록은 비어 있다.

스키마는 배포에 포함되지 않는다. Actions의 **Migrate database**(`workflow_dispatch`)가 `services/ai/scripts/migrate.py`를 실행한다. 입력 `environment`는 `production` 또는 `staging`이고, 선택한 GitHub environment의 시크릿 `DATABASE_URL`을 쓴다. 전송 기본은 `tcp`이며, 입력 `transport`로 `websocket`을 고를 수 있다. `db/migrations/`는 파일 이름 순으로 한 번씩 적용되고 `schema_migrations`에 기록된다. 적용한 파일은 고치지 않고 다음 번호로 추가한다.

`0046_rag_nodes_archived.sql`은 코드와 순서가 무관하다. 배포 전에 적용하면 이미 보관된 서류·경력 근거·저장 공고의 검색 노드가 바로 지워지고, 서류 노드의 `document_id`가 채워져 빠른 매칭이 서류 기준으로 동작한다. 되돌릴 때는 `DROP FUNCTION rag_nodes_drop_archived() CASCADE;`를 실행한다. 지운 노드와 채운 `document_id`는 되돌릴 필요가 없다.

`0048_documents_purge_index_fit_cache_fk.sql`도 코드와 순서가 무관하다. 보관된 서류의 `updated_at` 부분 인덱스를 만들고, `posting_fit_cache`의 고아 행을 지운 뒤 `document_id`와 `posting_id`에 `ON DELETE CASCADE` 외래 키를 건다. 운영 적용은 이 파일 하나다. 번호가 더 큰 마이그레이션이 있으면 0048 다음에 번호 순으로 적용한다. 되돌릴 때는 헤더의 `DROP INDEX`와 두 `DROP CONSTRAINT`를 실행한다.

`develop`으로 들어오는 PR은 바뀐 경로의 테스트만 돌린다.

### 배포 대상

저장소 변수 `DEPLOY_BRANCH`가 비어 있으면 프로덕션 배포 브랜치는 `main`이다. `DEPLOY_BRANCH`가 `develop`이 아닐 때, `develop` push는 스테이징을 배포한다.

| 조건 | GitHub environment | Worker | VPS compose |
| --- | --- | --- | --- |
| `develop` push (`DEPLOY_BRANCH` ≠ `develop`) | `staging` | `push-be-staging`, `push-be-core-staging` (`wrangler deploy --env staging`) | `infra/vps/compose.staging.yaml` |
| `DEPLOY_BRANCH`(기본 `main`) push | `production` | `push-be`, `push-be-core` | `infra/vps/compose.yaml` |

두 경우 모두 ai·gateway·core·db 테스트를 켜고 `deploy`를 켠다. `test-vps`는 vps 경로이거나 `deploy`가 켜졌을 때 돈다. 스테이징 게이트웨이의 `workers_dev` 호스트는 `push-be-staging`이다.

## 브랜치 규칙

기본 브랜치는 `develop`이다. 작업 브랜치는 `develop`에서 만들고, PR은 `develop`으로 연다. `main`에는 릴리스 PR로만 반영한다.

## 관련 저장소

- [push-be](https://github.com/push-dot/push-be) — 이 저장소
- [push-fe](https://github.com/push-dot/push-fe) — 웹·모바일 모노레포
- [fo-web](https://github.com/push-dot/fo-web) — 웹 앱
- [fo-mobile](https://github.com/push-dot/fo-mobile) — 모바일 앱
- [push-workspace](https://github.com/push-dot/push-workspace) — 통합 워크스페이스와 제품 문서
- [push-langdig](https://github.com/push-dot/push-langdig) — 랜딩 페이지
