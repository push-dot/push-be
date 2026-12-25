# Push BE

구직자와 채용 담당자를 잇는 Push의 백엔드 API예요.

Push는 구직자가 공고를 읽고 서류를 쓰고 지원하는 일, 채용 담당자가 공고를 만들고 지원자를 검토하는 일을 AI 대화로 처리해요. 이 저장소는 Push 앱과 Push Bot이 호출하는 `/api/v1` 전체를 담당해요. 공개 입구는 Cloudflare Worker 게이트웨이 하나이고, 계정·채용·결제 데이터는 코어 Worker가, AI 실행은 VPS의 Python 서비스 둘이 맡아요. 개인 사용자의 봇은 `push-bot`, 기업의 채용 에이전트는 `push-agent`예요.

## 주요 기능

- **개인 커리어 봇** (`push-bot`): 공고를 읽어 요구 사항과 적합도를 정리하고, 이력서·포트폴리오·자기소개서를 `mode_select → intake → analyze → strategy → craft → review → publish → present` 흐름으로 함께 써요. 면접 준비, 지원 현황, 받은 제안, 일정도 대화로 관리해요.
- **기업 채용 에이전트** (`push-agent`): 공고 작성, 지원자 서류 검토, 면접 설계, 인재 소싱과 오퍼 발송을 네 흐름으로 도와요. 판단은 담당자에게 남기고 근거와 확인할 점만 제시해요.
- **승인 카드와 스트리밍**: Bot의 답은 SSE로 흐르고, 선택·승인·계획·서류·적합도·결과 카드는 A2UI 스냅샷으로 와요. 사용자에게 닿는 일은 승인 카드를 거쳐요.
- **자료함과 기억**: 서류, 링크, 북마크, 파일을 한곳에서 관리하고 30일 동안 되돌릴 수 있어요. Bot은 사용자가 알려 준 선호를 기억으로 남겨 다음 대화에 써요.
- **문제해결 프로젝트**: 공고의 빈틈을 메우는 프로젝트를 기획하고, GitHub Actions에서 실행해 결과물과 경력 근거로 남겨요. 실행은 크레딧이나 사용자의 BYOK 키로 해요.
- **채용 마켓**: 공고 검색, 프로필, 글과 댓글, 팔로우, 커피챗 제안까지 구직자와 기업이 만나는 표면을 제공해요.
- **요금제와 입장**: FREE·PRO·ULTRA 요금제와 크레딧, App Store·Google Play·토스 결제를 지원해요. Push Bot은 선착순 200자리와 초대 링크로 입장해요.
- **연동과 알림**: Google(Gmail 동기화는 베타, Calendar), GitHub App을 연동하고 Expo 푸시·메일·문자로 알려요. 지원 제출은 직접 기록 방식이고, 사이트 어댑터 자동 제출은 확장 지점으로 설계되어 있어요.

## 요구 사항

- Node.js 22와 npm (워크스페이스)
- Python 3.12 이상과 uv
- Docker (로컬 Postgres 16 + pgvector)
- git
- Neon `DATABASE_URL` (게이트웨이·코어를 로컬에서 띄울 때)

## 시작하기

```sh
npm ci
docker compose -f infra/docker-compose.yml up -d --build
(cd services/gateway && npx wrangler dev)
(cd services/core-api && npx wrangler dev)
```

로컬 compose는 Postgres, `push-bot`(8080), `push-agent`(8081)을 띄우고 마이그레이션도 함께 적용해요. 게이트웨이와 코어는 Neon HTTP 드라이버를 쓰므로 로컬에서 띄우려면 Neon `DATABASE_URL`이 있어요.

## 구조

```text
services/gateway/    공개 입구 Worker: 인증, SSE, 라우팅
services/core-api/   코어 Worker: 계정, 채용, 결제, 자료
services/code-api/   Code 세션 Worker: PRO/ULTRA 코딩 에이전트, 플러그인
services/ai/         FastAPI + LangGraph AI
  src/app/           공용 엔진, 도메인, 큐, RAG
  src/push_bot/      개인 커리어 봇과 워커
  src/push_agent/    기업 채용 에이전트와 워커
services/sms-api/    VPS 문자 발송 중계
packages/contracts/  OpenAPI 스펙과 A2UI 카탈로그
db/migrations/       SQL 마이그레이션
infra/               로컬 compose, VPS 운영 구성
```

## 테스트와 CI

| 명령 | 확인하는 것 |
|---|---|
| `npm test` | 게이트웨이·코어 테스트 |
| `npm run typecheck` / `npm run contracts` | 타입 검사 / OpenAPI·타입 생성 |
| `cd services/ai && uv run pytest` | AI 테스트 |
| `cd services/ai && uv run ruff check . && uv run mypy` | AI 린트 (CI는 ruff가 실패하면 멈추고, mypy는 아직 넘어가요) |

CI는 `.github/workflows/ci.yml`이 맡아요. 바뀐 경로의 테스트만 돌리고, DB 검사와 VPS compose 검사도 함께 해요.

`health` 검사는 500줄 넘는 파일, 꺼 둔 린트, 빈 catch 같은 수를 세고 `health.json`보다 나빠지면 실패해요.
수가 줄었으면 `python3 scripts/health.py --write`로 `health.json`을 낮춰서 함께 커밋하세요.
`python3 scripts/health.py --list <rule>`로 해당하는 줄을 모두 볼 수 있어요.

## 관련 링크

- [스테이징 API](https://push-be-staging.youngjoon568.workers.dev/api/v1/healthz)
- [운영 API](https://push-be.youngjoon568.workers.dev/api/v1/healthz)
- [웹](https://push.devcyjoon.tech)
- [VPS 운영 문서](infra/vps/README.md)
- [A2UI 카드 규격](packages/contracts/a2ui/README.md)
- [OpenAPI 스펙](packages/contracts/openapi.json)
- [push-fe](https://github.com/push-dot/push-fe) · [fo-web](https://github.com/push-dot/fo-web) · [fo-mobile](https://github.com/push-dot/fo-mobile) · [push-workspace](https://github.com/push-dot/push-workspace)
