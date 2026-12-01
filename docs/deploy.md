# 서버 배포 (Docker)

리눅스 서버(Ubuntu 기준)에 Docker로 Wink를 올리는 방법입니다.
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

- `ENCRYPTION_KEY`는 **한 번 정하면 바꾸거나 잃어버리면 안 됩니다.** 바뀌면 DB에 저장된 토큰을 복호화할 수 없습니다. 따로 안전한 곳에 보관하세요.
- GitHub App 키는 `secrets/` 폴더에 두면 컨테이너 안 `/app/secrets/`에 읽기 전용으로 연결됩니다.

```bash
mkdir -p data secrets
scp github-app.pem <서버>:~/Wink/secrets/   # 로컬 PC에서 실행
```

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
docker image prune -f
```

## 5. 자주 쓰는 명령

```bash
docker compose ps              # 상태 (healthy 여부)
docker compose logs --tail 100 # 최근 로그
docker compose restart         # 재시작
docker compose down            # 중지
```

## 6. DB 백업

DB는 서버의 `data/wink.db` 하나입니다. 컨테이너를 지워도 남지만, 주기적으로 복사해 두세요.

```bash
cp data/wink.db backups/wink-$(date +%F).db
```

## 7. OAuth 콜백용 HTTPS (노션·GitHub 연결 기능을 붙일 때)

Express 서버는 서버 내부(`127.0.0.1:3000`)에서만 열려 있습니다.
노션·GitHub 콜백은 외부 HTTPS 주소가 필요하므로, 도메인을 서버 IP에 연결한 뒤 Caddy로 HTTPS를 붙입니다.

```bash
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile <<'EOF'
wink.example.com {
    reverse_proxy 127.0.0.1:3000
}
EOF
sudo systemctl reload caddy
```

- 방화벽(보안 그룹)에서 80, 443 포트를 열어야 인증서가 발급됩니다.
- 콜백 주소 예: `https://wink.example.com/notion/callback`, `https://wink.example.com/github/setup`
