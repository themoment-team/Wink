#!/usr/bin/env bash
# main에 새 커밋이 있으면 서버에 배포한다. 서버의 cron이 주기적으로 실행한다 (docs/deploy.md 8번).
# - 새 버전은 app.next에서 따로 빌드하므로, 빌드가 실패해도 실행 중인 봇은 그대로다
# - 새 버전이 정상적으로 뜨지 않으면 이전 코드와 DB로 되돌린다
# - 실패한 커밋은 다시 시도하지 않는다. 다시 시도하려면: deploy.sh --retry
set -euo pipefail
umask 077
export LC_ALL=C.UTF-8

BASE="${WINK_HOME:-$HOME/wink}"
REPO="$BASE/repo"
APP="$BASE/app"
NEXT="$BASE/app.next"
PREV="$BASE/app.prev"
DB="$BASE/data/wink.db"
BACKUPS="$BASE/backups/deploy"
READY_TRIES="${READY_TRIES:-45}" # 2초 간격
export PATH="$BASE/node/bin:$PATH"

# 이 경로가 바뀌었을 때만 봇을 재시작한다 (문서·하네스 변경은 건너뜀)
APP_PATHS=(src prisma prisma7.config.ts assets package.json package-lock.json tsconfig.json)

log() { echo "$(date '+%F %T') $*"; }

fail() {
  echo "$new" > "$BASE/deploy.failed"
  log "배포 실패 (${new:0:7}): $*"
  exit 1
}

# /health 응답과 디스코드 로그인을 모두 확인한다
wait_ready() {
  local since="$1" i
  for ((i = 0; i < READY_TRIES; i++)); do
    # grep -q는 먼저 끝나면서 pipefail에 걸릴 수 있어 쓰지 않는다
    if curl -fs -m 3 -o /dev/null http://127.0.0.1:3000/health &&
      sudo journalctl -u wink --since "@$since" -o cat --no-pager | grep "로그인 완료" > /dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}

build_next() {
  rm -rf "$NEXT" && mkdir "$NEXT" &&
    git -C "$REPO" archive "$new" | tar -x -C "$NEXT" &&
    cd "$NEXT" &&
    nice npm ci --no-audit --no-fund &&
    nice npx prisma generate &&
    nice npm run build &&
    cd "$BASE"
}

rollback() {
  log "이전 버전으로 되돌립니다"
  sudo systemctl stop wink || true
  # app.prev는 교체 직전에 비우므로, 있으면 교체가 일어났다는 뜻이다
  if [ -d "$PREV" ]; then
    rm -rf "$APP"
    mv "$PREV" "$APP"
  fi
  # 새 버전이 마이그레이션을 적용했을 수 있으므로 DB도 함께 되돌린다
  if [ "$started" = 1 ]; then
    rm -f "$DB-journal" "$DB-wal" "$DB-shm"
    cp -p "$backup" "$DB" || log "DB 복구 실패. 백업: $backup"
  fi
  local since
  since=$(date +%s)
  sudo systemctl start wink || true
  if wait_ready "$since"; then
    log "이전 버전으로 복구했습니다"
  else
    log "복구한 버전도 정상이 아닙니다. 직접 확인이 필요합니다: sudo journalctl -u wink -n 50"
  fi
}

# 실행 중에 이 파일이 새 버전으로 바뀌어도 안전하도록 전체를 함수로 감싼다
main() {
  exec 9> "$BASE/deploy.lock"
  flock -n 9 || exit 0

  if [ "${1:-}" = "--retry" ]; then rm -f "$BASE/deploy.failed"; fi

  git -C "$REPO" fetch -q origin main
  new=$(git -C "$REPO" rev-parse origin/main)
  old=$(cat "$BASE/deployed" 2> /dev/null || true)
  if [ "$new" = "$old" ]; then exit 0; fi
  if [ "$new" = "$(cat "$BASE/deploy.failed" 2> /dev/null || true)" ]; then exit 0; fi
  git -C "$REPO" reset -q --hard "$new"

  if [ -n "$old" ] && git -C "$REPO" diff --quiet "$old" "$new" -- "${APP_PATHS[@]}"; then
    echo "$new" > "$BASE/deployed"
    log "봇 코드 변경 없음, 재시작 생략 (${new:0:7})"
    exit 0
  fi

  log "배포 시작: ${old:0:7} → ${new:0:7}"
  build_next || fail "빌드 실패, 실행 중인 봇은 그대로입니다"

  mkdir -p "$BACKUPS"
  backup="$BACKUPS/$(date +%Y%m%d-%H%M%S)-${new:0:7}.db"
  started=0
  rm -rf "$PREV"

  local since
  # 봇을 멈춘 뒤 복사해야 DB 사본이 깨지지 않는다
  if sudo systemctl stop wink &&
    cp -p "$DB" "$backup" &&
    cp -p "$APP/.env" "$NEXT/.env" &&
    mv "$APP" "$PREV" &&
    mv "$NEXT" "$APP" &&
    since=$(date +%s) &&
    started=1 &&
    sudo systemctl start wink &&
    wait_ready "$since"; then
    echo "$new" > "$BASE/deployed"
    rm -f "$BASE/deploy.failed"
    ls -1t "$BACKUPS"/*.db | tail -n +6 | xargs -r rm -- # 최근 5개만 남긴다
    log "배포 완료 (${new:0:7})"
  else
    rollback
    fail "새 버전이 정상적으로 시작되지 않았습니다"
  fi
}

main "$@"
