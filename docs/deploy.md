# 서버 배포 (Docker)

리눅스 서버(Ubuntu 기준)에 Docker로 Wink를 올리는 방법입니다.
현재 운영 서버의 자동 배포는 [8번](#8-자동-배포-systemd로-운영-중인-서버)을 보세요.
컨테이너가 시작될 때 `prisma migrate deploy`로 DB 마이그레이션을 먼저 적용하고 봇을 실행합니다.

## 1. 서버 준비 (처음 한 번)

```bash
# Docker 설치
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER   # 다시 로그인해야 적용됨

# 코드 받기
git clone https://github.com/themoment-team/Wink.git
cd Wink
```

## 2. 환경변수와 키 파일

```bash
cp .env.example .env
vi .env
```

| 키 | 값 |
|---|---|
| `DISCORD_TOKEN` | 봇 토큰 |
| `ENCRYPTION_KEY` | `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` 로 만든 값 |
| `DATABASE_URL`, `PORT` | 비워 두기 (docker-compose.yml이 `file:/app/data/wink.db`, `3000`으로 지정) |
| `TASK_DONE_BRANCH` | 연결된 PR이 머지되면 노션 태스크를 '완료'로 바꿀 브랜치. 비우면 `develop` |

- 태스크 자동 동기화는 GitHub App의 **Pull requests: Read-only** 권한이 필요합니다. 권한을 추가하면 설치한 조직·계정에서 승인해야 적용됩니다.

- `ENCRYPTION_KEY`는 **한 번 정하면 바꾸거나 잃어버리면 안 됩니다.** 바뀌면 DB에 저장된 토큰을 복호화할 수 없습니다. 따로 안전한 곳에 보관하세요.
- GitHub App 키는 `secrets/` 폴더에 두면 컨테이너 안 `/app/secrets/`에 읽기 전용으로 연결됩니다.

```bash
mkdir -p data secrets
sudo chown 1000:1000 data   # 컨테이너는 node(uid 1000) 사용자로 실행되어 DB를 쓰려면 필요
```

로컬 PC에서 키 파일을 서버로 보낸 뒤, 서버에서 컨테이너 사용자만 읽을 수 있게 권한을 줄입니다.

```bash
scp github-app.pem <서버>:~/Wink/secrets/   # 로컬 PC에서 실행

# 서버에서 실행
sudo chown 1000:1000 secrets/github-app.pem
sudo chmod 600 secrets/github-app.pem
```

> `data` 폴더를 만들지 않고 실행하면 Docker가 root 소유로 만들어 봇이 DB를 쓰지 못하고 재시작을 반복합니다. 이때는 위 `chown`을 실행한 뒤 다시 시작하세요.

## 3. 실행

```bash
docker compose up -d --build
docker compose logs -f        # "[bot] ... 로그인 완료"가 보이면 성공
curl http://127.0.0.1:3000/health   # ok
```

> 같은 봇 토큰으로 로컬(`npm run dev`)과 서버를 동시에 켜면 버튼이 두 번 처리됩니다. 서버를 켠 뒤에는 로컬 봇을 끄거나 테스트용 봇 토큰을 따로 쓰세요.

## 4. 업데이트

```bash
git pull
docker compose up -d --build
```

## 5. 자주 쓰는 명령

```bash
docker compose ps              # 상태 (healthy 여부)
docker compose logs --tail 100 # 최근 로그
docker compose restart         # 재시작
docker compose down            # 중지
```

- `restart: unless-stopped`는 프로세스가 **종료됐을 때만** 다시 시작합니다. `unhealthy`로 표시돼도 자동으로 재시작하지 않으니, 그때는 로그를 확인하고 직접 `docker compose restart` 하세요.
- 처음 시작할 때는 마이그레이션 때문에 `healthy`가 되기까지 최대 2분 정도 걸릴 수 있습니다.

## 6. DB 백업

DB는 서버의 `data/wink.db` 하나입니다. 컨테이너를 지워도 남지만, 주기적으로 백업해 두세요.
봇이 쓰는 중인 DB를 그대로 `cp`하면 깨진 사본이 나올 수 있으므로 `sqlite3 .backup`을 사용합니다.

```bash
sudo apt install -y sqlite3   # 처음 한 번
mkdir -p backups
sqlite3 data/wink.db ".backup backups/wink-$(date +%F).db"
```

`sqlite3`를 쓸 수 없다면 봇을 멈춘 뒤 복사하세요.

```bash
docker compose stop
cp data/wink.db backups/wink-$(date +%F).db
docker compose start
```

- 백업에는 암호화된 노션·GitHub 토큰이 들어 있습니다. `backups/`는 git과 Docker 이미지에서 제외되어 있지만, 서버 밖으로 옮길 때도 주의하세요.

## 7. OAuth 콜백용 HTTPS (노션·GitHub 연결 기능을 붙일 때)

Express 서버는 서버 내부(`127.0.0.1:3000`)에서만 열려 있습니다.
노션·GitHub 콜백은 외부 HTTPS 주소가 필요하므로, 도메인을 서버 IP에 연결한 뒤 Caddy로 HTTPS를 붙입니다.

> 아래 명령은 `/etc/caddy/Caddyfile`을 **덮어씁니다.** Caddy를 새로 설치한 서버 기준입니다.
> 이미 다른 사이트를 Caddy로 운영 중이라면 덮어쓰지 말고, 기존 파일에 아래 `wink.example.com { ... }` 블록만 추가하세요.

Caddy는 Ubuntu 22.04 이하 기본 저장소에 없으므로 공식 저장소를 추가해 설치합니다.
명령이 바뀌었을 수 있으니 [공식 설치 문서](https://caddyserver.com/docs/install#debian-ubuntu-raspbian)와 한 번 비교해 보세요.

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg
sudo chmod o+r /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

`wink.example.com`은 실제 도메인으로 바꿔서 실행하세요.

```bash
sudo tee /etc/caddy/Caddyfile <<'EOF'
wink.example.com {
    reverse_proxy 127.0.0.1:3000
}
EOF
sudo systemctl reload caddy
```

- 방화벽(보안 그룹)에서 80, 443 포트를 열어야 인증서가 발급됩니다.
- 콜백 주소 예: `https://wink.example.com/notion/callback`, `https://wink.example.com/github/setup`

## 8. 자동 배포 (systemd로 운영 중인 서버)

지금 운영 서버는 Docker가 아니라 systemd 서비스(`wink`)로 봇을 실행합니다. 1~4번의 Docker 방식과 **동시에 쓰지 마세요.** 봇이 두 개 떠서 버튼이 두 번 처리됩니다.

- **CI**: PR과 `main` 푸시마다 GitHub Actions(`.github/workflows/ci.yml`)가 빌드를 검사합니다.
- **CD**: 서버의 cron이 2분마다 `deploy/deploy.sh`를 실행해 `main`의 새 커밋을 배포합니다. 서버가 직접 가져오므로 GitHub에 서버 접속 키를 저장하지 않습니다.

| `~/wink/` 아래 | 내용 |
|---|---|
| `app` | 실행 중인 코드와 `.env` |
| `app.prev` | 직전 버전 |
| `repo` | 배포용 git 저장소 (직접 고치지 않기) |
| `data/wink.db` | DB |
| `backups/deploy` | 배포 직전 DB 백업 (최근 5개) |
| `deployed` / `deploy.failed` | 마지막으로 배포한 / 실패한 커밋 |
| `deploy.log` | 배포 로그 |

배포 순서는 이렇습니다. 빌드는 봇을 켜 둔 채로 하고, 백업과 교체를 하는 동안만 잠깐 멈춥니다.

1. `app.next`에서 새 버전을 빌드합니다. 실패하면 실행 중인 봇은 그대로 둡니다.
2. 봇을 멈추고 DB를 백업한 뒤 코드를 교체하고 다시 시작합니다. 마이그레이션은 시작할 때 적용됩니다.
3. `/health`와 디스코드 로그인을 확인합니다. 정상이 아니면 이전 코드와 DB로 되돌립니다.

봇 코드가 바뀌지 않은 커밋(문서 등)은 재시작하지 않습니다.

### 사전 준비

자동 배포는 봇이 이미 systemd로 실행 중인 서버에 붙입니다. 아래 항목이 없으면 스크립트가 봇을 건드리지 않고 멈춥니다.

- `~/wink/node`: Node.js 24 (`~/wink/node/bin/node`)
- `~/wink/app`: 빌드된 코드와 `.env`. `DATABASE_URL`과 `GITHUB_PRIVATE_KEY_PATH`는 절대 경로로 적습니다. (폴더가 배포 때마다 교체됨)
- `~/wink/data/wink.db`: DB
- cron을 실행하는 사용자의 비밀번호 없는 `sudo` 권한 (`systemctl`, `journalctl`)
- `/etc/systemd/system/wink.service`: `<사용자>`를 바꿔서 만든 뒤 `sudo systemctl daemon-reload && sudo systemctl enable --now wink`

```ini
[Unit]
Description=Wink Discord bot
After=network-online.target
Wants=network-online.target

[Service]
User=<사용자>
WorkingDirectory=/home/<사용자>/wink/app
Environment=NODE_ENV=production TZ=Asia/Seoul
Environment=PATH=/home/<사용자>/wink/node/bin:/usr/bin:/bin
ExecStartPre=/home/<사용자>/wink/node/bin/npx prisma migrate deploy
ExecStart=/home/<사용자>/wink/node/bin/node dist/index.js
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

### 처음 한 번 설정

```bash
git clone https://github.com/themoment-team/Wink.git ~/wink/repo
bash ~/wink/repo/deploy/deploy.sh   # 첫 배포를 직접 실행해 확인
crontab -e                          # 아래 한 줄 추가
```

```cron
*/2 * * * * /bin/bash $HOME/wink/repo/deploy/deploy.sh >> $HOME/wink/deploy.log 2>&1
```

### 자주 쓰는 명령

```bash
tail -f ~/wink/deploy.log                      # 배포 로그
sudo journalctl -u wink -n 50                  # 봇 로그
bash ~/wink/repo/deploy/deploy.sh --retry      # 실패한 커밋 다시 배포
```

- 되돌리려면 문제가 된 PR을 GitHub에서 Revert해 `main`에 머지합니다. 이미 적용된 DB 마이그레이션은 되돌아가지 않습니다.
- 새 환경변수가 필요한 PR은 머지하기 **전에** 서버의 `~/wink/app/.env`에 값을 넣어 두세요.
- 자동 배포를 잠시 끄려면 `crontab -e`에서 해당 줄 앞에 `#`을 붙입니다.
