#!/bin/sh
# Back up and restore Canary's Docker data folder. See docs/docker.md.
#
#   sh scripts/docker-data.sh backup
#   sh scripts/docker-data.sh restore canary-data-backup-YYYYMMDD-HHMMSS
#
# Run it in the folder that holds compose.yaml and canary-data. It never
# deletes your data: a restore moves the current folder aside first. Every
# run ends with Canary started again, or says how to start it.

set -u

DATA=canary-data
NOW=$(date +%Y%m%d-%H%M%S)
if [ "$(id -u)" -eq 0 ]; then SUDO=; else SUDO=sudo; fi

say() { printf '%s\n' "$*"; }

start_canary() {
  if docker compose up -d --force-recreate canary; then
    return 0
  fi
  say "Canary did not start. Fix the error above, then run: docker compose up -d --force-recreate canary"
  return 1
}

# A usable Canary database: a complete SQLite file holding Canary's tables.
is_canary_db() {
  db=$1
  $SUDO test -s "$db" || return 1
  [ "$($SUDO head -c 15 "$db")" = "SQLite format 3" ] || return 1
  page_size=$($SUDO od -An -tu1 -j16 -N2 "$db" | awk '{ print $1 * 256 + $2 }')
  [ "$page_size" -eq 1 ] && page_size=65536
  pages=$($SUDO od -An -tu1 -j28 -N4 "$db" | awk '{ print (($1 * 256 + $2) * 256 + $3) * 256 + $4 }')
  size=$($SUDO cat "$db" | wc -c)
  [ "$pages" -gt 0 ] && [ "$size" -eq $((page_size * pages)) ] || return 1
  $SUDO grep -q -a schema_migrations "$db"
}

# A copy that is complete: every file the same as in the source folder.
same_folder() {
  $SUDO diff -r "$1" "$2" >/dev/null 2>&1
}

backup() {
  name="$DATA-backup-$NOW"
  partial="$name.partial"
  [ -d "$DATA" ] || { say "No $DATA folder here. Run this in the folder with compose.yaml."; exit 1; }
  [ -e "$name" ] && { say "$name already exists. Wait a second and run this again."; exit 1; }
  if ! docker compose stop canary; then
    say "Could not stop Canary, so no backup was made. Canary was not changed."
    exit 1
  fi
  if $SUDO cp -a "$DATA" "$partial" && same_folder "$DATA" "$partial" \
    && is_canary_db "$partial/canary.db" && mv "$partial" "$name"; then
    start_canary || exit 1
    say "Backup saved in $name"
    exit 0
  fi
  $SUDO rm -rf "$partial"
  say "BACKUP FAILED: the copy is incomplete (is the disk full?). No backup was saved."
  start_canary
  exit 1
}

restore() {
  backup=${1%/}
  if [ -z "$backup" ]; then
    say "Usage: sh scripts/docker-data.sh restore <backup folder>"
    say "Your backups:"
    ls -d "$DATA"-backup-* 2>/dev/null | grep -v '\.partial$' || say "  (none)"
    exit 1
  fi
  if ! is_canary_db "$backup/canary.db"; then
    say "$backup does not hold a complete Canary database. Nothing was changed."
    exit 1
  fi
  restoring="$DATA-restoring-$NOW"
  [ -e "$restoring" ] && { say "$restoring already exists. Wait a second and run this again."; exit 1; }
  if ! { $SUDO cp -a "$backup" "$restoring" && same_folder "$backup" "$restoring"; }; then
    $SUDO rm -rf "$restoring"
    say "Could not copy $backup (is the disk full?). Nothing was changed."
    exit 1
  fi
  if ! docker compose stop canary; then
    $SUDO rm -rf "$restoring"
    say "Could not stop Canary. Nothing was changed."
    exit 1
  fi
  previous=
  if [ -e "$DATA" ]; then
    previous="$DATA-before-restore-$NOW"
    if ! mv "$DATA" "$previous"; then
      $SUDO rm -rf "$restoring"
      say "Could not move $DATA aside. Nothing was changed."
      start_canary
      exit 1
    fi
  fi
  if ! mv "$restoring" "$DATA"; then
    [ -n "$previous" ] && mv "$previous" "$DATA"
    say "Could not put the backup in place. Your data was not changed."
    start_canary
    exit 1
  fi
  start_canary || exit 1
  say "Restored $backup."
  if [ -n "$previous" ]; then
    say "Your previous data is in $previous. Delete it only once your monitors are there again."
  fi
}

case "${1:-}" in
  backup) backup ;;
  restore) restore "${2:-}" ;;
  *)
    say "Usage: sh scripts/docker-data.sh backup"
    say "       sh scripts/docker-data.sh restore <backup folder>"
    exit 1
    ;;
esac
