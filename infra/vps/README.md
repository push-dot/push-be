# AI 서비스를 Hostinger KVM 2에 올리기

대상은 Ubuntu 24.04 VPS (2 vCPU / 8 GB)다. 관리 패널은 없다. `harden.sh`가 서버를 잠그고, GitHub Actions가 `deploy` 사용자로 배포한다. 비밀값은 저장소에 없고 사람이 서버에 입력하지도 않는다. 모두 GitHub Actions 시크릿에서 배포할 때 내려간다. `AI_ORIGIN`이 비어 있으면 게이트웨이는 500 `NOT_CONFIGURED`를 돌려준다. 서비스 바인딩은 없다.

## 사고 요약 (2026-10-21)

- 원인: Dokploy 패널이 `:3000`에 열려 있었고 첫 관리자 계정을 아무도 만들지 않은 상태였다. 봇이 먼저 관리자로 가입했다.
- 피해: 봇이 Dokploy가 쓰던 root SSH 키를 가져가 포트 스캔 웜을 설치했다. Hostinger가 VPS를 정지했다.
- 조치: VPS를 새 Ubuntu 이미지로 다시 설치한다. Dokploy를 없애고 아래 하드닝을 적용한다. 서버에 있던 비밀값은 모두 유출된 것으로 보고 교체한다.

## 하드닝 요약

| 영역 | 적용한 것 | 파일 |
| --- | --- | --- |
| 공개 포트 | 인바운드는 22, 80, 443만 연다. 80/443은 compose 안의 Traefik만 받는다. 컨테이너에서 호스트로 새 연결을 열 수 없다 | `bin/push-firewall` |
| 이그레스 | 호스트와 컨테이너 모두 SMTP(25, 465, 587, 2525), RFC1918·CGNAT·link-local(클라우드 메타데이터)로 나가는 연결을 버린다. 새 TCP 연결은 컨테이너 IP당 초당 20개(버스트 200), 호스트 전체 초당 30개(버스트 300)로 제한한다. 버린 패킷은 `push-fw-` 접두어로 커널 로그에 남는다 | `bin/push-firewall` |
| 방화벽 유지 | `push-firewall.service`가 부팅할 때마다 Docker보다 먼저 규칙을 만든다. `docker.service`는 이 유닛이 성공해야 시작한다 | `harden.sh` |
| 프록시 | Traefik v3, file provider만 쓴다(docker.sock 없음). Let's Encrypt TLS, HSTS 등 보안 헤더, 호출자가 주소를 함께 쓰므로 모두 합쳐 초당 200요청(버스트 400) 제한. 한 명은 게이트웨이가 센다. TLS 1.2 이상 | `traefik/` |
| 컨테이너 | 이미지는 모두 다이제스트로 고정한다. 모두 non-root, `read_only`, `cap_drop: [ALL]`, `no-new-privileges`, `pids_limit`, 메모리 한도. host 네트워크·docker.sock·privileged 없음. Redis는 비밀번호를 쓰고 내부 네트워크에만 있다 | `compose.yaml` |
| compose 검사 | 렌더한 설정에 docker.sock, `use_api_socket`, privileged, host 네임스페이스·네트워크, 쓰기 가능한 bind, 호스트 경로를 가리키는 볼륨(`driver_opts`), root 사용자(`root:root` 포함), 빌드의 host 네트워크·privileged·entitlements, 다이제스트 없는 이미지, 프록시 외 포트, Dokploy가 있으면 거부한다. CI와 VPS 배포 직전에 모두 돌린다. VPS 사본은 root 소유라 커밋으로 바꿀 수 없다 | `bin/check-compose` |
| SSH | root 로그인과 비밀번호 로그인을 끈다. `deploy`만 들어올 수 있다. 키 파일은 root 소유 `/etc/ssh/authorized_keys/deploy`라서 `deploy` 셸로 키를 추가할 수 없다. CI 키는 `push-deploy` 강제 명령에 묶여 셸을 얻지 못한다. 포워딩을 모두 끄고 지원되는 강한 KEX·암호·MAC만 남긴다 | `harden.sh`, `bin/push-deploy` |
| 무차별 대입 | fail2ban `sshd`(3회 실패 시 1시간, 반복하면 최대 1주), `recidive`. 방화벽에서도 SSH 새 연결을 출처당 분당 6개로 제한한다. 프록시 jail은 두지 않는다. 호출자가 Cloudflare Worker라서 공유 IP를 막으면 서비스가 멈춘다 | `harden.sh` |
| 커널 | `rp_filter`, 리다이렉트 거부, `tcp_syncookies`, `kptr_restrict=2`, `dmesg_restrict`, `ptrace_scope=2`, 비특권 BPF 금지, `/dev/shm` `noexec` 등 | `harden.sh` |
| 감사 | auditd가 `/etc/systemd`, `/etc/cron*`, `/etc/ssh`, `/root/.ssh`, `/home/*/.ssh`, `/usr/local/bin`, `/etc/docker`, 계정 파일, `/tmp`·`/dev/shm` 실행을 기록한다. `ausearch -k push-ssh`처럼 키로 찾는다 | `harden.sh` |
| 로그 보관 | IP가 남는 로그는 14일까지만 둔다. journald는 `MaxRetentionSec=14day`, `MaxFileSec=1day`. 컨테이너 로그도 journald에 쓰므로(compose의 `logging`) 같은 14일이다. `fail2ban.log`, rsyslog(`auth.log`, `kern.log` 등), `wtmp`, `btmp`는 빈 날에도 매일 회전하고(`ifempty`) 13개만 남긴다. 처음 실행할 때 한 번, 지금 쓰는 파일까지 강제로 회전한 뒤(Ubuntu가 `/etc/logrotate.conf`에만 두는 `su root adm`을 임시 설정 파일로 함께 넘긴다) 회전된 파일을 모두 지운다. 지우는 대상은 rsyslog 기본 설정이 쓰는 `syslog`, `auth.log`, `kern.log`, `mail.*`, `user.log`, `cron.log`, `daemon.log`, `debug`, `messages`, `lpr.log`와 `fail2ban.log`, `wtmp`, `btmp`, auditd의 `audit.log.N`이다. 회전이 끝나지 않으면(logrotate 실패, 10초 안에 새 `audit.log.1`이 없음) 마커 없이 멈추므로 `harden.sh`를 다시 돌린다(마커 `/var/lib/push/retention-14d-v2`). 마지막 접속 IP가 남는 `lastlog`는 매일 비운다. auditd는 매일 cron으로 회전하고 `num_logs = 14`. fail2ban 차단 DB는 `dbpurgeage = 1d`. 패키지 설정 파일을 직접 고치므로 업그레이드 때 로컬 값을 유지한다(`--force-confold`) | `harden.sh` |
| 로그 읽기 | `logreader` 계정의 키는 강제 명령 `push-logs`만 실행한다. 셸, 포워딩, docker 권한이 없다. 허용 목록에 있는 이벤트 이름·낱말·숫자만 나오고, 목록에 없는 값은 칸 이름만 나온다. 읽을 때마다 까닭을 `/var/log/push-log-reads.log`에 남긴다(2년). 운영 로그는 `--production on` 뒤에만 읽힌다. `--undo`로 되돌린다 | `install-push-logs.sh`, `bin/push-logs` |
| 업데이트 | unattended-upgrades가 Ubuntu 보안 업데이트와 Docker CE를 매일 설치하고, 필요하면 04:30(UTC)에 재부팅한다 | `harden.sh` |
| 감시 | `push-watchdog.timer`가 5분마다 확인한다. 아래 [경보 대응](#경보-대응)을 본다 | `bin/push-watchdog` |

Docker는 공식 저장소에서 설치한다. `daemon.json`은 `no-new-privileges`, `live-restore`, `icc: false`, `userland-proxy: false`, 주소 풀 `172.30.0.0/16`, `local` 로그 드라이버(20 MB × 5)를 쓴다. snapd, cups, avahi, rpcbind, ModemManager, postfix, exim4 등 쓰지 않는 서비스는 끄고 mask한다.

`harden.sh`를 다시 돌린 뒤 root 콘솔에서 아래를 확인한다. 하나라도 어긋나면 `harden.sh`가 중간에 멈춘 것이니 출력의 마지막 오류를 보고 다시 돌린다. 로그 항목(앞의 두 줄)은 마커 `retention-14d-v2`를 처음 쓰는 실행 직후에만 맞다. 그 뒤로는 매일 회전된 `.1` 파일이 정상으로 남는다. 회전 파일 이름은 Ubuntu 기본값(`dateext` 꺼짐)의 숫자 확장자를 전제로 한다. `dateext`를 켠 호스트라면 `-20261109` 같은 파일은 지워지지 않는다.

```bash
ls -l /var/log/audit/                                   # audit.log 하나만 있다
ls /var/log/{syslog,kern.log,auth.log,mail.*,user.log,cron.log,daemon.log,debug,messages,lpr.log,fail2ban.log,wtmp,btmp}.[0-9]* 2>&1   # 예전 회전 파일이 없다 (No such file)
stat -c '%n %a %U:%G' /var/log/wtmp /var/log/btmp       # 664 root:utmp, 660 root:utmp
journalctl | head -1                                    # 가장 오래된 줄이 14일 안이다
ls /var/lib/push/retention-14d-v2 && systemctl is-active rsyslog fail2ban auditd   # 마커가 있고 모두 active
systemctl status push-watchdog.timer --no-pager | head -3   # active (waiting)
ls /etc/cron.daily/push-lastlog-clear                   # 있다
# 그리고 harden.sh 출력 끝에 `harden.sh finished.` 요약이 있다 (다시 돌린 경우 watchdog은 이전 실행 덕에 active일 수 있다)
```

`deploy`는 `docker` 그룹이라 사실상 root와 같다. 그래서 CI 키는 강제 명령에 묶었고, 관리자 키는 따로 둔다.

## GitHub Actions 시크릿과 변수

배포 잡의 첫 단계가 필수 항목이 비었는지 확인한다. 하나라도 없으면 배포하기 전에 이름을 출력하고 멈춘다. GitHub는 `GITHUB_`로 시작하는 이름을 막아서 GitHub OAuth 앱은 `GH_OAUTH_*`로 넣고, CI가 앱이 읽는 `GITHUB_CLIENT_*`로 바꿔 쓴다.

필수 시크릿:

| 이름 | 쓰는 곳 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Worker 배포와 시크릿 쓰기 |
| `VPS_HOST` | VPS IP 또는 호스트 이름 |
| `VPS_SSH_KEY` | `deploy`용 CI 개인 키(ed25519). 공개 키는 `keys/push-deploy.pub` |
| `DATABASE_URL` | VPS, `push-be-core`, `push-be` |
| `SERVER_DATABASE_URL` | 선택. 있으면 VPS와 Worker가 `DATABASE_URL` 대신 쓴다. `push_server` 역할(0179)이라 행을 읽고 쓰기만 하고 테이블은 바꾸지 못한다. 마이그레이션은 계속 `DATABASE_URL`을 쓴다 |
| `REDIS_PASSWORD` | VPS |
| `AI_SHARED_SECRET` | VPS, `push-be-core`, `push-be` |
| `INTERNAL_API_SECRET` | VPS, `push-be-core`, `push-be`. AI 서비스가 act-as 요청에 HMAC 서명을 붙이는 키다. AI는 값을 보내지 않고 게이트웨이가 서명을 확인한 뒤 서비스 바인딩으로 core에 넘긴다 |
| `INTERNAL_JOB_TOKEN` | VPS, `push-be-core`. AI 서비스가 core `/api/v1/internal/notifications/*`를 부를 때 쓰는 Bearer 토큰 |
| `DISPATCH_SECRET` | VPS, `push-be-core`, `push-be`(게이트웨이가 5xx 응답을 디스패처에 알릴 때). `sms-api`도 이 값(`SMS_API_SECRET`)으로 core 요청을 확인한다 |
| `ADMIN_TOKEN` | VPS 디스패처 `/admin/*` (`owner` 운영자) |
| `ADMIN_TOKENS` | VPS 디스패처 `/admin/*` 운영자별 토큰(선택). `이름:토큰`의 쉼표 목록 |
| `TOKEN_ENCRYPTION_KEY` | `push-be-core`만. Google 연동 토큰, GitHub App 사용자 토큰, 토스 빌링키 암호화 키. VPS(Chromium이 도는 컨테이너)에는 넣지 않는다 |
| `OPENROUTER_API_KEY` | VPS. 디스패처도 이 키로 남은 잔액과 키 한도를 10분마다 읽는다 |
| `GOOGLE_CLIENT_SECRET` | `push-be-core` |
| `GH_OAUTH_CLIENT_SECRET` | `push-be-core` (`GITHUB_CLIENT_SECRET`으로 들어간다) |

선택 시크릿(비어 있으면 건너뛴다): `RESEND_API_KEY`(VPS, `push-be-core`), `DISCORD_ALERT_WEBHOOK_URL`, `ALERT_EMAIL_TO`(운영 경보 메일을 받는 주소. VPS와 `push-be-core`), `EXPO_ACCESS_TOKEN`, `SENS_ACCESS_KEY`·`SENS_SECRET_KEY`(VPS `sms-api`만. NCP가 VPS IP에서만 받는다. Worker에는 넣지 않는다). 관측성은 `SENTRY_DSN`(VPS와 두 Worker), `DD_API_KEY`(VPS와 두 Worker), `SENTRY_AUTH_TOKEN`(Worker 소스맵을 올릴 때만)을 넣으면 켜진다. 비우면 Sentry와 Datadog를 끄고 배포는 그대로 진행한다.

필수 변수: `AI_HOST`, `DISPATCH_HOST`, `CORE_ORIGIN`(AI 서비스가 부르는 core 주소. 운영 AI는 이것과 `INTERNAL_JOB_TOKEN`, `INTERNAL_API_SECRET` 없이 뜨지 않고 compose가 먼저 실패한다), `GOOGLE_CLIENT_ID`, `GH_OAUTH_CLIENT_ID`(`GITHUB_CLIENT_ID`로 들어간다), `VPS_SSH_HOST_KEY`(`harden.sh`가 출력한 `ssh-ed25519 AAAA…`. CI는 이 키만 믿는다. 처음 본 키를 믿지 않는다).

선택 변수: `AGENT_HOST`(push-agent의 공개 호스트. 비우면 push-agent는 큐로만 일하고 공개 경로가 없다), `QUEUE_BACKEND`, `EMBEDDING_PROVIDER`, `RERANK_PROVIDER`, `AI_BASE_URL`, `NEON_STORAGE_LIMIT_BYTES`, `ALERT_EMAIL_FROM`, `MAIL_FROM`(디스패처 운영 공지 메일의 보내는 주소. core와 같은 값), `AI_WORKER_CONCURRENCY`, `AGENT_WORKER_CONCURRENCY`, `INGEST_WORKER_CONCURRENCY`, `DEPLOY_BRANCH`, `SENS_SERVICE_ID`·`SMS_FROM`(VPS `sms-api`만), `SENTRY_ENVIRONMENT`, `DD_TRACES_SAMPLE_RATE`, `DD_SITE`(기본 `datadoghq.com`), `DD_ENV`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `SENTRY_ORG`·`SENTRY_PROJECT`(Worker 소스맵 업로드).

CI가 하는 일:

1. VPS: 저장소 tar를 `/opt/push-be/releases/<sha>`에 풀고, 위 값으로 `/opt/push-be/.env`(0600, `deploy` 소유)를 새로 쓴 뒤 `check-compose`를 통과하면 `docker compose up -d --build`를 실행한다. 설정이나 이미지가 달라진 컨테이너만 교체한다. `SENTRY_RELEASE`는 `services/ai`, `services/sms-api`, `infra/vps`, `ci.yml`을 마지막으로 바꾼 커밋이고, Traefik 설정은 이미지에 들어 있다(`traefik/Dockerfile`). 값은 로그에 찍지 않는다. 작은따옴표나 줄바꿈이 든 값은 거부한다. 최근 릴리스 3개만 남긴다.
2. Worker: `wrangler secret bulk`로 `push-be`와 `push-be-core`에만 시크릿을 쓴다. 다른 기존 시크릿은 그대로 둔다. OAuth 클라이언트 ID는 비밀이 아니지만 `wrangler deploy`가 지우지 않도록 시크릿으로 넣는다. `push-be-python`은 배포하지 않고 시크릿도 넣지 않는다. `AI_SHARED_SECRET`은 VPS·코어·게이트웨이가 같이 쓴다. 게이트웨이가 Python으로 넘길 때 `x-push-ai-secret`에 넣는다.
3. `https://<AI_HOST>/healthz`(push-bot)와 `https://<DISPATCH_HOST>/healthz`가 200을 줄 때까지 6분 동안 기다린다. `AGENT_HOST`가 있으면 `https://<AGENT_HOST>/healthz`(push-agent)도 기다린다. `https://<DISPATCH_HOST>/sms-api/healthz`(sms-api)도 기다린다. 그다음 `push-deploy ps`가 `push-agent`와 `sms-api` 컨테이너를 `(healthy)`로 보여 줄 때까지 각각 6분 동안 기다린다(`bin/service-healthy`). push-agent는 `AGENT_HOST`가 없으면 공개 주소가 없는데 core는 기업 턴을 항상 `q:agent*`에 넣으므로, 컨테이너가 뜨지 않으면 배포가 실패한다.
4. Worker 배포에 `--var AI_ORIGIN:https://<AI_HOST>`를 넘긴다. `AGENT_HOST`가 있으면 `--var AGENT_ORIGIN:https://<AGENT_HOST>`도 넘긴다.

### 배포 순서

1. 새 마이그레이션이 있으면 머지 전에 Migrate 워크플로를 운영과 staging 모두에 돌린다(`gh workflow run migrate.yml -f transport=tcp -f environment=staging`, 그다음 `-f environment=production`). 코드가 새 컬럼을 먼저 읽으면 배포 직후 500이 난다.
2. 게이트웨이, core, VPS는 같은 CI 실행으로 함께 나간다. act-as 서명 형식이 바뀌면 한쪽만 새 버전일 때 AI의 core 호출이 모두 401이 된다. 배포 잡 하나가 셋을 차례로 올리므로 잡을 나누거나 일부만 다시 돌리지 않는다.
3. `INTERNAL_ALLOWED_IPS`(게이트웨이)는 선택이다. 비우면 IP는 보지 않고 서명만 확인한다. 넣을 때는 VPS 출구 IP를 쉼표로 나열한다.
4. VPS 배포는 `push-bot`, `push-agent`, `dispatcher`를 새 컨테이너가 healthy가 된 다음에 바꾼다(최대 90초). 그 1분 동안 서비스마다 컨테이너가 둘이다. 남은 메모리가 그 서비스 한도 + 512 MB보다 적거나 `QUEUE_BACKEND=postgres`면 예전처럼 먼저 멈추고 새로 띄우며, 로그에 한 줄로 알려요. 새 컨테이너가 healthy가 되지 않으면 배포는 실패하고 예전 컨테이너가 계속 답해요. `picture-reader`는 같이 올라간다. healthy가 아니면 로그에 한 줄만 남고, 다른 서비스 배포는 실패하지 않는다.
   처음 한 번은 root가 `harden.sh`를 다시 돌려 `push-deploy`와 `push-watchdog`을 설치하세요. 로그 읽기 키를 쓰고 있으면 `install-push-logs.sh`도 다시 돌리세요(컨테이너 번호가 배포마다 늘어요).

## Neon 연결과 DB 풀

Postgres는 Neon이다. VPS는 compose로 AI를 돌리고 `DB_DRIVER=asyncpg`, `PG_TRANSPORT=tcp`로 접속한다. `push-be-core`는 Cloudflare Workers에서 `DATABASE_URL`로 같은 DB를 쓰되, Workers 런타임 규칙 때문에 `app.pgproto`가 **요청마다 ContextVar로 한 연결**만 연다(프로세스 단위 asyncpg 풀과 분리).

VPS에서는 `push-bot`, `push-agent`, `ingest-worker`, `dispatcher`, `notify-worker` 등 **여러 컨테이너**가 각자 `create_pool`을 연다. 기본은 컨테이너당 asyncpg `DB_POOL_MAX_SIZE=10`, checkpointer가 켜진 서비스는 추가로 `CHECKPOINTER_POOL_MAX_SIZE=4`다. `DB_POOL_MIN_SIZE=0`이면 유휴 시 연결을 들고 있지 않는다. `push-bot`과 `push-agent`는 예외다. `push-bot`의 풀은 자리 400개에 160이고, 둘 다 프로세스로 나눈다. 작업은 짧은 SQL 문 하나가 도는 동안만 연결을 쓰고, 모델이 답하는 동안은 연결을 들고 있지 않는다. `push-agent`의 풀은 `AGENT_WORKER_CONCURRENCY`와 같다.

| Neon 엔드포인트 | 용도 |
| --- | --- |
| **Pooled** (`…-pooler…neon.tech`, Neon 콘솔의 Pooled connection) | VPS `DATABASE_URL`, Workers 런타임. PgBouncer가 많은 클라이언트 연결을 적은 서버 연결로 묶는다. `DB_POOL_MAX_SIZE`를 올릴 때는 이 URL을 써야 한다. |
| **Direct** (pooler 없는 호스트) | compute당 `max_connections`가 작다. 여러 VPS 컨테이너 풀 + Workers 동시 호출이 겹치면 `too many connections`가 날 수 있다. `migrate.yml`처럼 마이그레이션 전용으로만 쓰는 편이 낫다. |

Neon 문서: [Connection pooling](https://neon.com/docs/connect/connection-pooling). 풀 크기 튜닝은 `DB_POOL_*`, `CHECKPOINTER_POOL_MAX_SIZE` env로 한다. 기본 10/4는 풀러 URL을 전제로 한 보수적인 상한이다.

## DB 백업과 복원 연습

Neon 시점 복원(PITR)의 보존 기간은 요금제에 달렸다. 콘솔 **Settings > Storage**에서 확인한다. 기간 값은 이 문서에 적지 않는다.

복원 연습은 `scripts/db-restore-rehearsal.sh`가 한다. 부모 브랜치의 한 시점에서 `rehearsal-<UTC 시각>` 브랜치를 만들고, 그 브랜치에 `db/tests/schema_checks.sql`을 적용한 뒤 `schema_migrations`의 마지막 이름과 `users` 행 수를 읽는다. 필요한 env는 `NEON_API_KEY`, `NEON_PROJECT_ID`, `NEON_PARENT_BRANCH_ID`다. `NEON_DATABASE`(기본 `neondb`), `NEON_ROLE`(기본 `neondb_owner`), `REHEARSAL_AT`(RFC3339, 기본 1시간 전)은 선택이다. 마지막 줄이 `schema checks passed`로 끝나면 통과다. 만든 브랜치는 스크립트가 지우지 않는다. 승인 뒤 콘솔에서 손으로만 지운다.

백업은 `scripts/db-backup.sh`가 한다. `DATABASE_URL`, age 공개 키 `AGE_RECIPIENT`, `BACKUP_DIR`를 env로 준다. `pg_dump -Fc` 출력을 곧바로 `age`로 암호화하므로 평문 덤프는 디스크에 닿지 않는다. 파일 이름은 `push-<UTC 시각>.dump.age`다. age 개인 키는 서버나 저장소에 두지 않는다. 볼트 마스터 키와 암호화 키는 백업과 같은 곳에 두지 않는다. 정기 백업은 아직 없다. cron도 워크플로 스케줄도 없다.

운영 마이그레이션(`Migrate database`, production) 직전 사본은 `scripts/neon-backup-branch.sh`가 만든다. 이름은 `backup-<UTC 시각>`이고, 7일 뒤 Neon이 스스로 지운다. 만든 뒤 만료 시각을 다시 읽어서 다르면 실패로 끝난다. 브랜치가 이미 10개면 아무것도 만들지 않고 멈춘다. 이때는 `scripts/db-backup.sh`로 덤프를 먼저 뜬 다음 `dump_taken`을 켜고 다시 실행한다. production 환경에 secret `NEON_API_KEY`(프로젝트 범위 키)와 변수 `NEON_PROJECT_ID`가 필요하다.

실제 복원 순서:

1. 복원 시점 브랜치를 만든다. 연습 스크립트에 `REHEARSAL_AT`을 주거나 콘솔에서 만든다.
2. 그 브랜치에서 `schema_checks.sql`이 통과하는지 확인한다.
3. 앱 `DATABASE_URL`을 바꾸기 전에 운영 책임자 승인을 받는다.

## 테스트 서버 (staging)

develop에 push하면 테스트 서버가 배포된다. main은 지금처럼 운영 서버로 간다.

| 구성 | 운영 | 테스트 |
|---|---|---|
| 게이트웨이 | `push-be` | `push-be-staging` (`https://push-be-staging.<account>.workers.dev/api/v1`) |
| core | `push-be-core` | `push-be-core-staging` |
| AI (VPS) | compose 프로젝트 `push-ai`, `/opt/push-be` | `push-ai-staging`, `/opt/push-be-staging`, `compose.staging.yaml` |
| DB | Neon 기본 브랜치 | Neon `staging` 브랜치 |
| 모델 | 요금제별 | 스테이징: 모든 요금제 `deepseek/deepseek-v4.1-flash-1017`. 프로덕션: GitHub 변수 `MODEL_*` (비우면 `app/config.py` 기본값) |
| 로그인 | OAuth, 전화 | 위에 더해 `DEV_AUTH_TOKEN`. 전화 인증번호는 테스트 `sms-api`가 실제 문자로 보낸다 |

- 테스트 AI는 운영 Traefik과 운영 `embed`를 함께 쓴다. 그래서 운영을 먼저 배포해야 한다. 운영 프로젝트가 만드는 전용 네트워크 `push-ai_staging-edge`(프록시만 연결)와 `push-ai_embed-shared`(`embed`만 연결)로만 이어지고, 운영 `edge`·`push-internal`에는 붙지 않는다. Redis와 워커는 테스트 프로젝트 자체 `internal` 네트워크에 있다.
- GitHub 환경 `staging`이 `DATABASE_URL`, `REDIS_PASSWORD`, `AI_SHARED_SECRET`, `INTERNAL_API_SECRET`, `INTERNAL_JOB_TOKEN`, `DISPATCH_SECRET`, `ADMIN_TOKEN`, `TOKEN_ENCRYPTION_KEY`(core만), `DEV_AUTH_TOKEN`과 변수 `AI_HOST`, `DISPATCH_HOST`, `CORE_ORIGIN`을 덮어쓴다. 나머지는 저장소 값을 쓴다.
- 운영 프록시가 테스트 호스트를 받으려면 저장소 변수 `STAGING_AI_HOST`, `STAGING_DISPATCH_HOST`가 있어야 한다. 테스트 push-agent에 공개 호스트를 주려면 `STAGING_AGENT_HOST`(저장소 변수)와 `staging` 환경의 `AGENT_HOST`를 같은 값으로 넣는다.
- 운영 프록시는 `STAGING_DISPATCH_HOST`를 `staging-dispatcher:8091`로 보낸다. `push-ai_staging-edge`에서 이 이름은 `staging-front`(Traefik, 128 MB)가 가진다. `staging-front`는 `/sms-api/`를 `staging-sms-api`로, 나머지를 디스패처(`staging-dispatcher-app`)로 보낸다(`traefik/staging-front*.yml`). 그래서 테스트 서버의 경로는 운영 프록시를 다시 배포하지 않고 테스트 배포만으로 바뀐다. `test/routes.sh`가 실제 Traefik 이미지로 이 경로들을 확인한다.
- `ENTRANCE_KEY`를 넣으면 디스패처 호스트의 `/api/v1/`와 `/health` 요청을 게이트웨이로 넘긴다. 테스트 서버는 `staging-front`가, 운영 서버는 `proxy`가 넘긴다. 우리 서버를 먼저 거치는 입구이고, `ENTRANCE_KEY`가 비어 있으면 꺼진다. 키는 GitHub 환경 `staging`에만 있다. 한 사람(로그인)은 1분에 600번까지 요청할 수 있다.
- 마이그레이션은 `gh workflow run migrate.yml --ref develop -f transport=tcp -f environment=staging`으로 돌린다.
- 처음 한 번은 root가 `push-deploy`를 다시 설치하고 `/opt/push-be-staging`을 만들어야 한다. `harden.sh`를 다시 돌리거나 아래 세 줄을 실행한다.
- 테스트 서버의 한 부분이 잠깐 없을 때 사용자에게 무엇이 보이는지 확인하려면 Actions에서 `Staging away` 워크플로를 실행하세요(`push-deploy staging away <part> <seconds>`, 5~60초 뒤에 스스로 돌아와요).
- 테스트 서버의 사진 읽기는 평소에는 꺼져 있어요. Actions에서 `Staging reader`를 실행하면 그때만 켜져요(`push-deploy staging reader start <분>`, 1에서 180, 비우면 30분). 그 시간이 지나면 스스로 꺼지고, `staging reader stop`은 바로 꺼요. 메모리가 부족하거나 배포 중이면 `reader: skipped (memory)` 또는 `reader: skipped (deploy)`로 끝나고, 그 결과는 확인이 성공한 것이 아니에요. 꺼져 있는 동안 사진은 확인되지 않은 것으로 거절돼요. 다른 서비스는 이 컨테이너를 기다리지 않아요.
- 이 명령을 쓰려면 root가 `push-deploy`를 한 번 더 설치해요(아래 `install ... bin/push-deploy` 줄).
- 처음 쓰기 전에 root로 새 `push-deploy`를 한 번 설치하세요(아래 `install ... bin/push-deploy` 줄).

```bash
install -d -o deploy -g deploy -m 0750 /opt/push-be-staging /opt/push-be-staging/releases
install -m 0755 /opt/push-be/current/infra/vps/bin/push-deploy /usr/local/bin/push-deploy
install -m 0755 /opt/push-be/current/infra/vps/bin/check-compose /usr/local/lib/push/check-compose
```

## 새 VPS 준비

1. Hostinger에서 Ubuntu 24.04를 다시 설치한다. root 비밀번호를 길게 정한다. 이 비밀번호는 Hostinger 브라우저 콘솔에서만 쓴다.
2. `AI_HOST`와 `DISPATCH_HOST`의 A 레코드가 이 VPS를 가리키는지 확인한다(sslip.io 이름은 IP에서 바로 나온다).
3. 노트북에서 스크립트와 관리자 공개 키를 올린다.
   ```bash
   scp -r infra/vps root@<VPS_IP>:/root/push-vps
   scp ~/.ssh/id_ed25519.pub root@<VPS_IP>:/root/push-vps/admin.pub
   ```
4. root로 실행한다. CI 공개 키는 기본값 `keys/push-deploy.pub`를 쓴다.
   ```bash
   ssh root@<VPS_IP> bash /root/push-vps/harden.sh --admin-key /root/push-vps/admin.pub
   ```
   다른 CI 키를 쓰려면 `--deploy-key <공개 키 또는 파일>`을 더한다. 플래그는 여러 번 줄 수 있고, `DEPLOY_PUBKEYS`·`ADMIN_PUBKEYS` 환경 변수(줄마다 키 하나)도 받는다. 공개 키만 받는다.
5. 이 root 세션을 닫지 말고 새 터미널에서 `ssh deploy@<VPS_IP>`가 되는지 확인한다. 이제 root SSH와 비밀번호 로그인은 꺼져 있다.
6. 출력된 `SSH host key` 값을 GitHub 변수 `VPS_SSH_HOST_KEY`에 넣는다. `VPS_HOST` 시크릿이 이 IP인지 확인한다.
7. 5번에서 열어 둔 root 세션에서 `rm -rf /root/push-vps`를 실행하고 세션을 닫는다.
8. `main`에 푸시하거나 CI를 다시 실행해 배포한다.
9. 경보 경로를 확인한다. 콘솔에서 `rm /var/lib/push-watchdog/*.base && systemctl start push-watchdog`를 실행하면 Discord(또는 메일)에 `baseline recorded; alerts are armed`가 온다.

`harden.sh`는 다시 실행해도 안전하다. VPS의 `check-compose`와 `push-watchdog`은 root 소유 사본이라 저장소에서 바꿔도 `harden.sh`를 다시 실행해야 반영된다. Docker 저장소 키는 공개된 지문(`9DC8 5822 9FC7 DD38 854A E2D8 8D81 803C 0EBF CD88`)과 다르면 설치를 멈춘다. 실행할 때마다 키 목록을 통째로 바꾸고, 설정 파일을 다시 쓰고, 감시 기준선을 새로 잡는다. root가 필요하므로 Hostinger 콘솔에서 실행한다.

Neon 스키마는 여전히 수동이다. `services/ai/scripts/migrate.py` 또는 마이그레이션 워크플로로 `db/migrations/` 전체를 순서대로 적용한다. 0027·0028은 인덱스를 만드는 동안 해당 테이블 쓰기를 잠깐 막으니 한가한 시간에 돌린다. 업로드 파일 바이트는 R2에만 있다. 0113은 R2로 옮기지 않은 바이트가 남아 있으면 멈추니 먼저 `scripts/r2-backfill.py`를 돌린다.
`services/ai/scripts/seed_local.py`는 `APP_ENV=development`가 아니면 종료한다. 프로덕션에서 실행하지 않는다.

## 교체 런북

| 대상 | 방법 |
| --- | --- |
| 앱 비밀값(`DATABASE_URL`, `AI_SHARED_SECRET`, `INTERNAL_API_SECRET`, `INTERNAL_JOB_TOKEN`, `DISPATCH_SECRET`, `ADMIN_TOKEN`, `REDIS_PASSWORD`, API 키, OAuth 비밀) | 발급처에서 새 값을 만든다 → GitHub 시크릿을 바꾼다 → 배포를 다시 실행한다. CI가 VPS `.env`와 게이트웨이·코어 Worker를 한 번에 바꾼다. 여러 곳이 같은 값을 쓰는 비밀은 배포하는 몇 분 동안 맞지 않을 수 있다. `AI_SHARED_SECRET`을 바꾸면 지운 메모리의 해시(30일 보관)가 더 이상 맞지 않아, Bot이 같은 메모리를 다시 만들 수 있다 |
| `DATABASE_URL` | Neon에서 역할 비밀번호를 재설정한다. 이전 값은 그 즉시 막힌다. 바로 위 방법으로 배포한다 |
| `TOKEN_ENCRYPTION_KEY` | core만 쓴다. 값을 바꾸면 저장된 Google 연동 토큰, GitHub App 사용자 토큰, 토스 빌링키를 복호화할 수 없다. 재암호화 마이그레이션 없이 값을 바꾸지 않는다 |
| `VAULT_MASTER_KEY` | core만 쓴다. 사용자별 보안 입력 데이터 키를 감싸는 키다. 지금은 staging에만 넣는다. VPS에는 넣지 않는다. 값을 바꾸면 저장된 보안 입력을 복호화할 수 없으니 재암호화 없이 바꾸지 않는다 |
| CI 배포 키 | `ssh-keygen -t ed25519 -C push-deploy-<날짜>`로 새 키를 만든다 → `keys/push-deploy.pub`를 바꾼다 → 콘솔에서 `harden.sh --deploy-key <새 .pub> --admin-key …`를 다시 실행한다(이전 키는 지워진다) → `VPS_SSH_KEY` 시크릿을 새 개인 키로 바꾼다 |
| 관리자 키 | `harden.sh`를 새 `--admin-key`로 다시 실행한다. 빼면 그 키는 지워진다 |
| VPS 재설치 | 새 VPS 준비를 처음부터 한다. 호스트 키가 바뀌므로 `VPS_SSH_HOST_KEY`도 바꾼다 |

## 경보 대응

VPS가 통째로 멈추면 아래 경보도 나가지 못해서, Cloudflare에서 도는 core-api가 15분마다 `DISPATCH_HOST`와 `AI_HOST`의 `/healthz`를 확인한다. 90초 동안 답이 없으면 `ALERT_EMAIL_TO`로 "AI 서버가 응답하지 않아요" 메일을 보내고(2시간마다 다시), 답이 돌아오면 다시 응답한다는 메일을 보내며, 기록은 `ops_alerts`의 `server_down`·`server_back`에 남는다.

`push-watchdog`가 5분마다 확인하는 것:

| 경보 | 뜻 |
| --- | --- |
| `units`, `cron` | systemd 유닛 또는 cron 항목이 생기거나 바뀌었다. `pkg …` 줄은 패키지 업데이트일 수 있다 |
| `access` | `authorized_keys`, sshd·sudo·PAM 설정, `/etc/ld.so.preload`가 바뀌었다 |
| `binaries` | `/usr/local/bin`, `/usr/local/sbin`, `/usr/local/lib/push`, `/etc/docker`가 바뀌었다 |
| `users` | 계정이나 `root`·`sudo`·`adm`·`docker` 그룹 구성원이 바뀌었다 |
| `listeners` | 호스트에 새 리스닝 소켓이 생겼다 |
| `containers` | 처음 보는 컨테이너가 떴거나, 컨테이너의 이미지·privileged·호스트 네임스페이스·추가 권한이 바뀌었다. 이미지 다이제스트를 올린 배포 직후 한 번은 정상이다 |
| `procs` | `/tmp`, `/var/tmp`, `/dev/shm`, `/root`, `/home`에서 실행 중인 프로세스나 masscan·xmrig 같은 이름이 있다 |
| `confold` | 업그레이드가 `/etc` 아래 `*.dpkg-dist`를 남겼다. `--force-confold`가 우리가 고친 설정을 지키고 새 기본값을 옆에 둔 것이다. `diff <파일> <파일>.dpkg-dist`로 보고, 필요한 변경만 옮긴 뒤 `.dpkg-dist`를 지운다 |
| `firewall` | 방화벽이 나가는 연결을 버렸다. `*-LIMIT`은 연결 속도 초과(스캐너), `*-DROP`은 SMTP·사설망 시도다. `PUSH chains are missing`은 규칙이 사라졌다는 뜻이다 |

알림은 Discord 웹훅으로 먼저 보내고, 실패하면 Resend로 `ALERT_EMAIL_TO`에 메일을 보낸다. 항상 저널(`journalctl -t push-watchdog`)에도 남는다. 같은 변화는 한 번만 알린다.

1. 기대한 변화인지 본다. `harden.sh`를 다시 실행했거나 패키지 업데이트(`pkg` 줄, 재부팅)라면 끝이다.
2. 자세히 본다(`deploy` 셸에서 가능하다).
   ```bash
   journalctl -t push-watchdog -n 50
   journalctl -k -g push-fw --since -1h        # SRC=가 출발지, DPT=가 목적지 포트
   docker ps --format '{{.Names}} {{.Networks}}'
   docker network inspect push-ai_edge push-ai_push-internal --format '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{"\n"}}{{end}}'
   ```
   `ausearch -k push-ssh -i`처럼 감사 로그는 콘솔에서 root로 본다.
3. 컨테이너 하나가 원인이면 그 컨테이너를 멈춘다. `docker stop push-ai-<서비스>-1`
4. 알 수 없는 유닛, cron, 키, 사용자, 프로세스면 침해로 본다. 정리하려 하지 않는다.
   1. Hostinger 패널에서 VPS를 멈추거나 패널 방화벽으로 22번만 남긴다.
   2. 위 교체 런북대로 모든 비밀값과 CI 키를 바꾼다.
   3. VPS를 다시 설치하고 새 VPS 준비를 처음부터 한다.

## 컨테이너와 메모리

KVM 2는 8,192 MB다. 관리 패널이 없어서 이 compose의 한도 합계 7,344 MB를 빼면 OS와 Docker에 약 0.8 GB가 남는다. tmpfs도 각 컨테이너 한도에 포함된다. 테스트 서버(`compose.staging.yaml`)의 한도 합계 2,208 MB도 같은 VPS에서 나간다. 둘을 더하면 9,552 MB라서, 배포한 뒤 `docker stats`로 실제 사용량을 꼭 확인한다.

| 서비스 | 하는 일 | 한도 |
| --- | --- | --- |
| `proxy` | Traefik. TLS를 끝내고 `AI_HOST` → `push-bot:8080`, `AGENT_HOST` → `push-agent:8080`, `DISPATCH_HOST` → `dispatcher:8091`, `DISPATCH_HOST/sms-api/*` → `sms-api:8092`로 보낸다. 80/443을 여는 유일한 서비스다 | 128 MB |
| `push-bot` | 앱의 봇과 개인 채팅. `q:chat:priority` → `q:chat` → `q:document` 순서로 읽는다. 채팅, 서류 생성, 공고 적합도를 처리한다. `SERVE_API=1`이라 core로 아직 옮기지 않은 Python 경로(임시 `ai-api`)도 같은 프로세스에서 받는다. 하네스 산출물은 DB와 객체 저장소에 남는다. 이미지 타깃은 `push-bot`이고 Chromium이 들어 있다. `WORKER_PROCESSES`(기본 2)만큼 한 컨테이너에서 프로세스를 띄우고, 1보다 크면 8080 포트는 첫 프로세스만 연다. 동시에 답하는 자리는 `AI_WORKER_CONCURRENCY`(기본 200)이고 메모리 한도에 맞춰야 한다. 200자리는 1,536 MB, 400자리는 2,048 MB 이상이 필요하다. | 1,536 MB |
| `push-agent` | 웹의 기업 에이전트. `q:agent:priority` → `q:agent` 순서로 읽고 기업 턴(`employer_ai`)만 처리한다. `SERVE_API=1`로 회사 대화의 읽기 경로(`turns`, `artifacts`, `share`)와 `/healthz`를 받는다. 이미지 타깃은 `push-agent`이고 Chromium과 개인 봇 코드가 없다. `ai-data` 볼륨은 읽기 전용이다 | 384 MB |
| `ingest-worker` | `q:ingest`. 업로드, 링크, GitHub, 공고를 잘라 `rag_nodes`에 색인한다 | 512 MB |
| `picture-reader` | 사진 속 글자를 읽는다. 포트가 없고 `reader` 네트워크만 쓴다. `push-bot`과 `ingest-worker`만 그 네트워크에 있다 | 1,200 MB |
| `dispatcher` | outbox를 Redis Streams로 넘기고, 지연 큐를 승격하고, 멈춘 작업을 되돌린다. `/internal/kick`, `/internal/followup`, `/admin/*`, 경보를 맡는다. 유지보수 루프가 만료된 `rate_limits`와 삭제 요청 후 30일이 지난 계정을 지운다 | 256 MB |
| `notify-worker` | `q:notify`. 알림 행을 쓰고 Expo 푸시를 보낸다 | 256 MB |
| `sms-api` | core가 보낸 인증 문자를 네이버 클라우드 SENS로 보낸다(`services/sms-api`, 표준 라이브러리만 쓴다). SENS 키는 이 컨테이너에만 있다. NCP 서브 계정 키를 이 VPS IP에서만 쓰도록 묶었기 때문이다. `x-push-sms-api-secret`이 `DISPATCH_SECRET`과 다르면 401이다. SENS가 202 외를 주면 502, 5초 안에 답이 없으면 504를 돌려주고, 로그에는 번호를 가려 남긴다. NCP는 VPS의 IPv4 하나만 허용하므로 SENS에는 IPv4로만 연결한다(`sens.py`의 `ipv4_connection`) | 64 MB |
| `redis` | 큐, 속도 제한, 락, 임베딩 캐시. 외부 포트가 없고 `push-internal` 네트워크에서만 열린다. AOF `everysec`과 RDB 스냅샷을 쓴다. `maxmemory 128mb`, `volatile-lru`라서 TTL이 있는 임베딩 캐시만 밀려나고 큐 데이터는 남는다 | 192 MB |
| `embed` | TEI `BAAI/bge-m3` (1024차원). 가중치만 약 2.3 GB라서 `--max-batch-tokens 2048`, `--max-concurrent-requests 8`로 활성 메모리를 줄였다 | 2,816 MB |
| `volume-init` | 배포할 때 한 번 돌고 끝난다. `traefik-acme`, `tei-models` 볼륨의 최상위 디렉터리 소유자를 non-root 사용자로 바꾼다. `CHOWN` 권한 하나만 있고 네트워크가 없다 | — |
| 합계 | | 7,344 MB |

- `rerank`(TEI `bge-reranker-v2-m3`)는 기본으로 띄우지 않는다. 이 모델도 가중치가 약 2.3 GB다. 재정렬은 `RERANK_PROVIDER=similarity`(기본값)로 임베딩 코사인 유사도를 쓴다. 쓰려면 VPS를 올린 뒤 `--profile rerank`로 `rerank`를 띄우고 `RERANK_PROVIDER=tei`를 넣는다.
- `embed`가 메모리 부족으로 재시작되면 VPS를 올린다. 서류 조각 텍스트는 외부 임베딩 제공사로 보내지 않는다.

배포한 뒤 `docker stats`로 실제 사용량을 확인한다.

## 전환과 되돌리기

| 변수 | 값 | 되돌리기 |
| --- | --- | --- |
| `QUEUE_BACKEND` | `redis` | `postgres`로 바꾸면 `push-bot`과 `push-agent`의 API 프로세스가 다시 `chat_jobs`를 직접 처리한다. `push-bot`은 회사가 없는 대화의 작업만, `push-agent`는 회사 대화의 작업만 가져간다. core에도 같은 값을 넣는다 |
| `EMBEDDING_PROVIDER` | `tei` | `tei`만 쓴다. 다른 값이면 서비스가 시작하지 않는다 |
| `RERANK_PROVIDER` | `similarity` | `tei`는 `rerank` 프로필을 띄웠을 때만 쓴다 |
| `EMBED_AT_ONCE`·`EMBED_BATCH` | `3`·`32` | 한 프로세스가 `embed`에 동시에 보내는 요청 수(1~8)와 요청 하나의 글 수(1~32). staging은 `1`·`4` |

기존 업로드를 `rag_nodes`에 다시 색인하려면 `q:ingest`에 `{"reindex": true}`를 넣는다. 그다음 `run_eval.py`로 검색 품질을 본다.

## 처리량 측정

`embed`가 뜬 뒤 컨테이너 안에서 측정한다. 업로드 1건(청크 60개)을 30초 안에 색인하는 것이 목표다.

```bash
docker compose -p push-ai --env-file /opt/push-be/.env -f /opt/push-be/current/infra/vps/compose.yaml exec ingest-worker python scripts/bench_embed.py
docker compose -p push-ai --env-file /opt/push-be/.env -f /opt/push-be/current/infra/vps/compose.yaml exec ingest-worker python eval/rag/run_eval.py --engine llamaindex
```

`meetsTarget`이 `false`면 VPS를 올린다.

## 관리 엔드포인트

디스패처 호스트에서 `Authorization: Bearer <ADMIN_TOKEN>`으로 부른다.

운영자마다 다른 토큰을 줘요. `ADMIN_TOKENS`에 `이름:토큰`을 쉼표로 이어서 넣어요. 이름은 소문자·숫자·하이픈 1~32자, 토큰은 32자 이상이에요. 예: `ADMIN_TOKENS=minji:<32자 이상>,hyunsoo:<32자 이상>`. 기존의 `ADMIN_TOKEN`은 `owner` 운영자 토큰으로 그대로 동작해요. 잘못된 항목은 건너뛰고 경고를 남겨요.

모든 `/admin/*` 호출은 `admin_access_log`에 운영자, 메서드, 경로, 응답 상태, 시각으로 2년 동안 남아요. 토큰과 요청 본문은 기록하지 않아요. core-api 크론이 1년 지난 `browser_actions`와 `bot_audit_events`를 지워요.

| 요청 | 결과 |
| --- | --- |
| `GET /admin/queue/stats` | 스트림별 `{length, oldestAgeSec, pending}`, 작업 종류별 24시간 `{waitP50, waitP95, runP50, runP95, failRate, dead}`, `neon:{dbSizeBytes, ragNodes}` |
| `GET /admin/doctor` | `db`·`queue`·`mail`·`sms`·`r2`·`model`을 동시에 확인한다. 각각 `ok`·`fail`·`skipped`이고 `ok`는 `fail`이 하나도 없을 때만 true다. 응답에는 이름과 상태만 있고 예외 메시지·URL·키는 넣지 않는다 |
| `GET /admin/jobs?status=DEAD` | 작업 목록 (최대 200건) |
| `POST /admin/jobs/{id}/retry` | `DEAD`·`FAILED` 작업을 `QUEUED`로 되돌리고 크레딧을 다시 예약한다. 아래 응답은 아무것도 바꾸지 않는다. 대상이 `DEAD`·`FAILED`가 아니면 `409` |
| `402 INSUFFICIENT_CREDITS` | 사용 가능 잔액이 예약액보다 적다. 잔액이 채워진 뒤 다시 부른다 |
| `503 BILLING_BUSY` | 결제 처리가 소유자 행을 3초 넘게 잡고 있다. 잠시 뒤 다시 부른다 |
| `POST /admin/jobs/{id}/cancel` | `QUEUED`·`RETRY`·`RUNNING` 작업을 취소하고 예약을 해제한다. 실행 중이던 워커가 취소 뒤에 남기는 사용량은 기록되지 않는다 |
| `POST /admin/queues/{name}/pause`, `/resume` | 워커가 그 스트림을 읽지 않게 하거나 다시 읽게 한다 |
| `POST /admin/notices` | 운영 공지(약관·처리방침 변경)를 한 번 보낸다. 아래 「운영 공지」 |

### 운영 공지

약관·처리방침을 바꿀 때 30일 전에 알린다. 한 요청이 살아 있는 모든 계정(탈퇴 신청 중 제외)에 `NOTICE` 알림을 쓰고, 모든 기기에 푸시를 보내고(Push, Push Bot 둘 다), 기업 계정 이메일로 같은 내용을 Resend로 보낸다. 서비스 운영에 필요한 법정 고지라 광고가 아니므로 광고 수신 동의와 알림 설정을 보지 않고 "(광고)"를 붙이지 않는다.

- `kind: "ad"`는 마케팅 수신에 동의한 계정에만 보내요. 기업 계정만이 아니라 이메일 주소가 있는 동의 계정 모두에 메일을 보내요.
- 광고는 한국 시간(Asia/Seoul)으로 21:00부터 다음 날 08:00까지 보낼 수 없어요(`422 QUIET_HOURS`). `dryRun: true`는 시간과 관계없이 확인할 수 있어요.
- 광고는 제목과 메일 제목이 `(광고)`로 시작해야 하고, 본문과 메일 `text`·`html`에 `수신 거부` 안내가 있어야 해요.
- 시행일은 보내는 날(Asia/Seoul) + 30일이다. `publishAt`으로 예약하면 예약한 날(Asia/Seoul) + 30일이다. 서버가 정하고, 제목·본문·메일의 `{effectiveOn}`을 `2027년 1월 5일`처럼 바꾼다.
- `key`가 같은 공지는 다시 보내지 않는다(`409 ALREADY_SENT`). 보낸 기록과 수는 `notice_broadcasts`에 남는다.
- `push`를 `false`로 주면 앱 안 공지만 만들고 기기 푸시는 보내지 않는다. 기본값은 `true`다.
- `publishAt`(ISO 시각)을 주면 그 시각에 보낸다. 지금부터 60일 안의 미래만 되고, 응답은 `202`와 `key`, `publishAt`, `effectiveOn`, `revision`이다. 예약한 공지는 그 시각까지 알림·푸시·메일을 쓰지 않는다.
- 예약한 공지는 `PATCH /admin/notices/{key}`로 고친다. 본문에 `revision`을 함께 보내고, `title`·`body`·`url`·`mail`·`publishAt` 중 바꿀 것만 보낸다. 서버는 `revision`이 같을 때만 고치고 1을 올린다. 다르면 `409 REVISION_CONFLICT`, 이미 보냈으면 `409 ALREADY_SENT`다.
- `POST /admin/notices/{key}/withdraw`는 공지를 거둔다. 예약한 공지는 보내지 않고, 보낸 공지는 앱 배너에서만 숨긴다. `notice_broadcasts` 행과 `NOTICE` 알림은 지우지 않는다. 두 번 불러도 처음 시각이 남는다.
- 만든·예약한·고친·거둔·예약 발송한 기록은 `admin_access_log`의 `detail`에 `key`, `action`(`send`·`schedule`·`patch`·`withdraw`·`scheduled_send`), `revision`으로 남는다. 예약 발송은 `operator`가 `dispatcher`다.
- `userIds`(최대 100개)를 주면 그 계정에만 보낸다. 앱 배너(`GET /api/v1/me/notice`)도 그 계정에만 보인다.
- `dryRun: true`는 아무것도 쓰지 않고, 날짜를 넣은 문구와 받는 사람 수(`personal`, `employer`, `emails`, `devices`)를 돌려준다.
- `mail`을 주었는데 `RESEND_API_KEY`나 `MAIL_FROM`이 없으면 `503`이다. `EXPO_ACCESS_TOKEN`이 없으면 알림 목록에만 쓰고 푸시는 0건이다.

```bash
curl -sS -X POST "https://$DISPATCH_HOST/admin/notices" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
  --data @infra/vps/notices/terms-1.1.json
```

`infra/vps/notices/terms-1.1.json`이 약관 1.1 공지 문구다(`key`, `title`, `body`, `url`, `mail.subject`·`text`·`html`, `dryRun`). `dryRun: true`로 들어 있으니 실제로 보낼 때는 `false`로 바꾸거나 지운다. 응답의 `effectiveOn`이 시행일이다.

보내는 순서:

1. staging(`STAGING_DISPATCH_HOST`)에 테스트 계정 `userIds`와 `key: "terms-1.1-test-<n>"`로 보내 앱 알림, 배너, 메일을 확인한다.
2. 운영에 `dryRun: true`로 문구와 수를 확인한다.
3. 운영에 `dryRun` 없이 보낸다. 응답의 `effectiveOn`을 적어 둔다.
4. 같은 날 push-fe `operator.ts`의 시행일을 그 날짜로 바꾸는 PR을 낸다(15항·부칙 표의 날짜 포함).
5. 그 PR을 배포한다.

## 경보

디스패처는 1분마다 Redis만 보고, 1시간 스윕 때 DB를 본다. 15초 틱도 Redis만 본다. 틱이 DB를 보는 때는 실행 중이거나 대기 중인 작업이 있을 때뿐이다. 놀고 있을 때 DB에 연결하지 않아야 Neon 컴퓨트가 5분 뒤 쉬는 상태로 들어간다.

| 조건 | 기준 | 주기 |
| --- | --- | --- |
| `queue_wait` | 가장 오래 기다린 메시지가 120초를 넘는다 | 1분 |
| `dead_recent` | 최근 10분 안에 `q:dead`에 들어온 작업이 있다 | 1분 |
| `heartbeat_lost` | 하트비트가 끊겨 `RETRY`로 되돌린 작업이 있다 | 1시간 |
| `db_size` | DB 크기가 `NEON_STORAGE_LIMIT_BYTES`의 80% 이상이다 | 1시간 |

같은 조건은 30분에 한 번만 보낸다. 조건이 풀리면 `[복구]`를 보낸다. Discord 웹훅(`DISCORD_ALERT_WEBHOOK_URL`)으로 보내고, 실패하면 Resend(`RESEND_API_KEY`)로 `ALERT_EMAIL_TO`에 메일을 보낸다. 임베딩 처리량 경보는 아직 없다. 처리량은 `bench_embed.py`로 배포 전에 잰다.

코드 밖에서 준비할 것:

1. Discord에 `#push-alerts` 채널과 웹훅을 만들어 `DISCORD_ALERT_WEBHOOK_URL`에 넣는다.
2. Better Stack 무료 업타임 체크 2개(게이트웨이 `/healthz`, `https://<AI_HOST>/healthz`)를 만들고 같은 Discord 채널에 연결한다. `AGENT_HOST`를 쓰면 `https://<AGENT_HOST>/healthz`도 추가한다.

매일 09:00(KST) GitHub Actions provider check가 임베딩·리랭크·공고 분석·문서 생성 호출을 확인하고, 실패하면 같은 Discord 채널로 알린다. 배포는 막지 않는다.

## 보관 정리

1시간 스윕마다 끝난 지 30일이 지난 `ai_jobs`(`DONE`, `FAILED`, `DEAD`, `CANCELLED`)를 지운다. `outbox`, `chat_events`, `credit_reservations`는 함께 지워지고, `ai_usage.job_id`는 `NULL`이 된다. 비용 기록인 `ai_usage` 행은 남는다.

## 로그와 추적

워커는 작업이 끝날 때마다 JSON 한 줄을 남긴다.

```json
{"jobId": "…", "type": "chat", "step": "done", "docIds": null, "promptHash": null, "tokensIn": null, "tokensOut": null, "latencyMs": 812}
```

`step`은 `done`, `failed`, `delayed`, `cancelled` 중 하나다. 핸들러가 `ctx.log`에 `docIds`, `promptHash`, `tokensIn`, `tokensOut`을 채우면 그 값이 들어간다.

관측성은 전부 선택이다. `SENTRY_DSN`이 없으면 Sentry를, `DD_API_KEY`와 `OTEL_EXPORTER_OTLP_ENDPOINT`가 모두 없으면 Datadog 전송을 끈다. 값이 없어도 서비스는 뜨고 요청은 정상으로 처리된다.

- **Sentry**: `services/gateway`와 `services/core-api`는 `@sentry/cloudflare`의 `withSentry`로 `fetch`(core는 `scheduled`도)를 감싼다. `services/ai`는 `sentry_sdk`를 쓴다. 세 서비스 모두 `SENTRY_DSN` 하나로 켜고, 프로젝트를 나누려면 배포에서 서비스별 DSN을 넣는다. 요청 본문·헤더·쿠키·쿼리스트링은 수집하지 않고(`data_collection` off, `max_request_body_size="never"`), `before_send`가 URL 자격증명과 `password|secret|token|api_key|database_url=` 값을 마스킹한다. `x-request-id`는 `request_id` 태그로 붙는다.
- **Datadog**: VPS는 Datadog Agent 없이 OpenTelemetry Python SDK로 `https://otlp.<DD_SITE>/v1/traces`·`/v1/logs`에 직접 보낸다(`dd-api-key` 헤더, traces에는 `compute_stats=true`). FastAPI 요청, httpx 호출, 워커의 `queue.job/<type>` 구간이 span이 된다. Workers는 `DD_API_KEY`가 있을 때만 `ctx.waitUntil`로 `https://http-intake.logs.<DD_SITE>/api/v2/logs`에 구조화 JSON을 비동기 전송한다. 전송이 실패해도 예외를 삼켜 응답에 영향을 주지 않는다.
- **로그 상관**: 요청 로그와 작업 로그에 `request_id`가 들어가고, 활성 span이 있으면 `dd.trace_id`·`dd.span_id`·`dd.service`·`dd.env`도 함께 들어간다. trace id는 Datadog가 쓰는 64-bit 10진 값으로 자른다.
- **로컬 Agent로 전환**: `OTEL_EXPORTER_OTLP_ENDPOINT=http://<agent>:4318`을 넣으면 코드를 바꾸지 않고 그 주소의 `/v1/traces`·`/v1/logs`로 보낸다.
- **소스맵**: `SENTRY_AUTH_TOKEN` 시크릿과 `SENTRY_ORG` 변수가 있으면 배포가 `wrangler deploy --dry-run` 산출물에 `sentry-cli sourcemaps inject`와 `upload`를 실행한다. `SENTRY_PROJECT`가 비면 `push-be`를 쓴다.

지금 span을 여는 곳은 `queue.job/<type>`(워커 작업 한 건), FastAPI 요청, httpx 호출이다. `rag.ingest`, `rag.search`, `llm.call`은 아직 span을 열지 않는다.

## 게이트웨이와 core

Worker 시크릿은 CI가 GitHub에서 쓴다(위 [GitHub Actions 시크릿과 변수](#github-actions-시크릿과-변수)). `wrangler deploy`는 plain vars를 `wrangler.jsonc`로 바꾸므로 `AI_ORIGIN`은 배포 `--var`로 넣는다. 값은 `https://<AI_HOST>`다. 끝 슬래시는 없다. `AI_HOST`가 비어 있으면 값은 `https://`가 된다. 대시보드에만 넣지 않는다. 오리진이 비어 있으면 AI 경로는 500 `NOT_CONFIGURED`다.

`push-be-core`의 `QUEUE_BACKEND`와 `DISPATCH_ORIGIN`은 `wrangler.jsonc`에 있다. `postgres`로 되돌리면 코어도 같은 `AI_ORIGIN`이 필요하다. 비어 있으면 채팅 잡 삽입 뒤에 500 `NOT_CONFIGURED`다. `DISPATCH_HOST`를 바꾸면 `DISPATCH_ORIGIN`과 `SMS_API_ORIGIN`도 같이 바꾼다.

Google OAuth 클라이언트의 승인된 리디렉션 URI에 `https://<게이트웨이 호스트>/api/v1/integrations/google/callback`을 추가한다. 이 경로는 이제 core가 받고, 요청이 들어온 게이트웨이 호스트로 콜백 주소를 만든다.

core는 작업을 넣고 커밋한 뒤 `DISPATCH_ORIGIN/internal/kick`을 부른다. 이 호출이 실패해도 작업은 `outbox`에 남고, 다음 1시간 스윕에서 처리된다. 디스패처가 다시 뜨면 첫 틱에서 바로 처리한다.

Bot의 예약 확인(follow-up)을 저장한 core는 `DISPATCH_ORIGIN/internal/followup`으로 id와 시각을 알린다. 디스패처는 Redis에 담아 두고, 시각이 되면 core의 `/api/v1/internal/notifications/followups-due`를 부른다. 정상일 때 예약 시각보다 20초 안에 시작한다. core가 답하지 않으면 1분 뒤에 다시 부르고, 10번까지 시도한다. Redis에서 사라진 예약과 이 기능이 배포되기 전의 예약은 core의 1시간 작업이 처리한다.
