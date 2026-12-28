#!/usr/bin/env bash
# Starts a built image and checks it: health, pages, backup and restore, stopping.
# Usage: scripts/check-image.sh IMAGE
set -eu
image=$1

echo '== Start container on a custom port and check health'
(
  docker run -d --name canary-ci -e PORT=8080 -p 8080:8080 "$image"
  cleanup() {
    status=$?
    if [ "$status" -ne 0 ]; then
      docker logs canary-ci || true
      docker inspect canary-ci || true
    fi
    docker rm -f canary-ci || true
    exit "$status"
  }
  trap cleanup EXIT
  for _ in $(seq 1 30); do
    curl -fsS http://127.0.0.1:8080/api/health >/dev/null 2>&1 && break
    sleep 1
  done
  curl -fsS http://127.0.0.1:8080/api/health | grep -q '"status":"ok"'
  curl -fsS http://127.0.0.1:8080/ | grep -q "<title>Canary</title>"
  curl -fsS http://127.0.0.1:8080/monitors/example | grep -q "<title>Canary</title>"
  # The build's compressed copies are sent. This script's name is the same in every build.
  headers=$(curl -fsS -D - -o /dev/null -H 'Accept-Encoding: br' http://127.0.0.1:8080/status/app.js)
  grep -qi '^content-type: *text/javascript' <<< "$headers"
  grep -qi '^content-encoding: *br' <<< "$headers"
  status=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/api/unknown)
  test "$status" = "404"
  health=""
  for _ in $(seq 1 90); do
    health=$(docker inspect --format '{{.State.Health.Status}}' canary-ci)
    [ "$health" = "healthy" ] && break
    sleep 1
  done
  echo "Docker health status: $health"
  test "$health" = "healthy"
)

echo '== Back up and restore in a read-only container as its own user'
(
  docker volume create canary-backup-data
  token=$(openssl rand -hex 32)
  docker run -d --name canary-backup --read-only -v canary-backup-data:/data -e ADMIN_TOKEN="$token" -p 8081:3000 "$image"
  cleanup() {
    status=$?
    if [ "$status" -ne 0 ]; then
      docker logs canary-backup || true
    fi
    docker rm -f canary-backup || true
    docker volume rm canary-backup-data || true
    exit "$status"
  }
  trap cleanup EXIT
  wait_health() {
    for _ in $(seq 1 30); do
      curl -fsS http://127.0.0.1:8081/api/health >/dev/null 2>&1 && return 0
      sleep 1
    done
    return 1
  }
  create() {
    curl -fsS -o /dev/null -X POST http://127.0.0.1:8081/api/v1/monitors \
      -H "Authorization: Bearer $token" -H "Content-Type: application/json" \
      -d "{\"name\":\"$1\",\"type\":\"push\",\"interval_seconds\":60}"
  }
  names() {
    curl -fsS http://127.0.0.1:8081/api/v1/monitors -H "Authorization: Bearer $token" | grep -o '"name":"[^"]*"' | sort | tr '\n' ' '
  }
  wait_health
  create "Before - Backup"
  docker exec canary-backup node dist-node/backup.js backup
  name=$(docker exec canary-backup ls /data/backups)
  echo "backup: $name"
  echo "$name" | grep -Eq '^canary-[0-9]{8}-[0-9]{6}\.db$'
  test "$(docker exec canary-backup id -un)" = node
  create "After - Backup"
  # Refused while Canary runs.
  if docker run --rm --read-only -v canary-backup-data:/data "$image" node dist-node/backup.js restore "$name"; then
    echo "restore ran while Canary was running"; exit 1
  fi
  docker stop canary-backup
  docker run --rm --read-only -v canary-backup-data:/data "$image" node dist-node/backup.js restore "$name"
  docker start canary-backup
  wait_health
  echo "monitors after restore: $(names)"
  test "$(names)" = '"name":"Before - Backup" '
  docker exec canary-backup sh -c 'ls /data/before-restore-*/canary.db'
)

echo '== Container stops on SIGTERM'
(
  docker run -d --name canary-stop -e PORT=8080 -p 8080:8080 "$image"
  cleanup() {
    status=$?
    if [ "$status" -ne 0 ]; then
      docker logs canary-stop || true
      docker inspect canary-stop || true
    fi
    docker rm -f canary-stop || true
    exit "$status"
  }
  trap cleanup EXIT
  for _ in $(seq 1 30); do
    curl -fsS http://127.0.0.1:8080/api/health >/dev/null 2>&1 && break
    sleep 1
  done
  curl -fsS http://127.0.0.1:8080/api/health | grep -q '"status":"ok"'
  docker kill --signal SIGTERM canary-stop
  running="true"
  for _ in $(seq 1 20); do
    running=$(docker inspect --format '{{.State.Running}}' canary-stop)
    [ "$running" = "false" ] && break
    sleep 0.5
  done
  echo "Container running after SIGTERM: $running"
  test "$running" = "false"
  exit_code=$(docker inspect --format '{{.State.ExitCode}}' canary-stop)
  echo "Container exit code: $exit_code"
  test "$exit_code" = "0"
)
