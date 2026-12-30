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
READY_TRIES="${READY_TRIES:-60}" # 2초 간격, 최소 2분
export PATH="$BASE/node/bin:$PATH"
legacy_database_created=0

# 이 경로가 바뀌었을 때만 봇을 재시작한다 (문서·하네스 변경은 건너뜀)
APP_PATHS=(src prisma prisma7.config.ts assets package.json package-lock.json tsconfig.json)

log() { echo "$(date '+%F %T') $*"; }

read_database_url() {
  local env="$1" value
  value=$(sed -n 's/^DATABASE_URL=//p' "$env" | tail -n 1)
  value="${value#\"}"
  value="${value%\"}"
  value="${value#'}"
  value="${value%'}"
  printf '%s\n' "$value"
}

database_path() {
  local env="$1" database_url path
  database_url=$(read_database_url "$env")
  if [ -z "$database_url" ]; then
    printf '%s\n' "$DB"
    return
  fi
  if [[ "$database_url" == file:/* ]]; then
    realpath -m -- "${database_url#file:}"
    return
  fi
  path="${database_url#file:}"
  (cd "$APP" && realpath -m -- "$path")
}

prepare_env() {
  local env="$1" database_url
  database_url=$(read_database_url "$env")
  if [ -z "$database_url" ] ||
    [[ "$database_url" == file:./* ]] ||
    [[ "$database_url" == file:../* ]] ||
    [[ "$database_url" != file:/* ]]; then
    local temp
    temp=$(mktemp)
    { grep -v '^DATABASE_URL=' "$env" || true; printf 'DATABASE_URL=file:%s\n' "$DB"; } > "$temp"
    mv -- "$temp" "$env"
    log "상대 DATABASE_URL을 고정 경로로 변경했습니다: file:$DB"
  fi
}

migrate_legacy_database() {
  if [ "$source_db" = "$DB" ] || [ ! -e "$source_db" ]; then return 0; fi
  if [ -e "$DB" ]; then
    log "배포를 중단합니다. 기존 DB와 고정 DB가 모두 있습니다: $source_db, $DB"
    log "데이터 손실 방지를 위해 DB를 수동으로 확인한 뒤 다시 실행해 주세요"
    return 1
  fi
  local temp="$DB.tmp.$$"
  if mkdir -p "$(dirname "$DB")" &&
    cp -p "$source_db" "$temp" &&
    mv -- "$temp" "$DB"; then
    legacy_database_created=1
    log "기존 DB를 고정 경로로 이전했습니다: $source_db → $DB"
  else
    rm -f -- "$temp"
    return 1
  fi
}

fail() {
  echo "$new" > "$BASE/deploy.failed"
  log "배포 실패 (${new:0:7}): $*"
  exit 1
}

# 봇을 멈추기 전에 필요한 것이 모두 있는지 확인한다
preflight() {
  local path
  for path in "$APP/.env" "$BASE/node/bin"; do
    if [ ! -e "$path" ]; then
      log "배포할 수 없습니다. 없는 파일: $path (docs/deploy.md 8번 참고)"
      return 1
    fi
  done
  if ! sudo -n systemctl cat wink > /dev/null 2>&1; then
    log "배포할 수 없습니다. wink 서비스와 비밀번호 없는 sudo 권한을 확인하세요 (docs/deploy.md 8번 참고)"
    return 1
  fi
}

# /health 응답과 디스코드 로그인을 모두 확인한다
# (마이그레이션은 systemctl start가 끝나기 전에 실행되므로 이 대기 시간에 들어가지 않는다)
wait_ready() {
  local since="$1" i port
  port=$(sed -n 's/^PORT=//p' "$APP/.env" | tail -n 1 | tr -cd '0-9')
  for ((i = 0; i < READY_TRIES; i++)); do
    # grep -q는 먼저 끝나면서 pipefail에 걸릴 수 있어 쓰지 않는다
    if curl -fs -m 3 -o /dev/null "http://127.0.0.1:${port:-3000}/health" &&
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
  if [ "$legacy_database_created" = 1 ]; then
    rm -f -- "$DB" "$DB.tmp.$$"
    legacy_database_created=0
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

# 실행 중에 이 파일이 새 버전으로 바뀌어도 안전하도록 전체를 함수로 감싸고,
# 끝난 뒤 파일을 더 읽지 않도록 마지막 줄에서 바로 exit 한다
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

  preflight || exit 1

  database_url=$(read_database_url "$APP/.env")
  source_db=$(database_path "$APP/.env")
  app_path=$(realpath -m -- "$APP")
  # 앱 폴더 안의 DB는 앱 교체 때 사라지므로 고정 경로로 이전한다.
  # 앱 밖의 절대 경로는 기존 경로를 계속 운영 DB로 사용한다.
  if [ -n "$database_url" ] &&
    [[ "$source_db" != "$app_path" && "$source_db" != "$app_path/"* ]]; then
    DB="$source_db"
  fi
  if [ ! -e "$source_db" ] && [ ! -e "$DB" ]; then
    log "배포할 수 없습니다. DB가 없습니다: $source_db 또는 $DB"
    exit 1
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
    migrate_legacy_database &&
    cp -p "$DB" "$backup" &&
    cp -p "$APP/.env" "$NEXT/.env" &&
    prepare_env "$NEXT/.env" &&
    mv "$APP" "$PREV" &&
    mv "$NEXT" "$APP" &&
    since=$(date +%s) &&
    started=1 &&
    sudo systemctl start wink &&
    wait_ready "$since"; then
    echo "$new" > "$BASE/deployed"
    rm -f "$BASE/deploy.failed"
    # 최근 5개만 남긴다. cp -p는 수정 시각을 유지하므로 파일 이름의 시각으로 정렬한다
    printf '%s\n' "$BACKUPS"/*.db | sort | head -n -5 | xargs -r rm --
    log "배포 완료 (${new:0:7})"
  else
    rollback
    fail "새 버전이 정상적으로 시작되지 않았습니다"
  fi
}

main "$@"; exit
