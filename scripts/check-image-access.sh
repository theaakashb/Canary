#!/usr/bin/env bash
# Checks that a built image refuses clients outside ALLOWED_CLIENTS and stays healthy.
# Usage: scripts/check-image-access.sh IMAGE
set -eu
image=$1

docker run -d --name canary-access -e ALLOWED_CLIENTS=192.0.2.1 -p 127.0.0.1:3000:3000 "$image"
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker logs canary-access || true
    docker inspect canary-access || true
  fi
  docker rm -f canary-access || true
  exit "$status"
}
trap cleanup EXIT
for _ in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health || true)
  [ "$code" != "000" ] && break
  sleep 1
done
# From the host the request arrives through Docker, not from the container's loopback.
for path in / /api/health; do
  status=$(curl -s -o refused.html -w '%{http_code}' "http://127.0.0.1:3000$path")
  echo "$path -> $status"
  test "$status" = "403"
  grep -q "ALLOWED_CLIENTS" refused.html
done
health=""
for _ in $(seq 1 90); do
  health=$(docker inspect --format '{{.State.Health.Status}}' canary-access)
  [ "$health" = "healthy" ] && break
  sleep 1
done
echo "Docker health status: $health"
test "$health" = "healthy"
docker exec canary-access node -e "fetch('http://127.0.0.1:3000/api/health', { headers: { 'X-Forwarded-For': '192.0.2.1' } }).then((r) => process.exit(r.status === 403 ? 0 : 1))"
