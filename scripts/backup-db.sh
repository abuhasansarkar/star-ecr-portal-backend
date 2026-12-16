#!/bin/sh
# StarPay database backup.
#
# Writes a compressed pg_dump (custom format, restorable with pg_restore) to BACKUP_DIR and deletes
# backups older than BACKUP_RETENTION_DAYS. Run it at least daily from cron or your scheduler, and copy
# BACKUP_DIR to storage in another location (object storage, another server). Bookkeeping law requires
# the sales journal to be kept for 5 years, so keep monthly copies for that long.
#
#   DATABASE_URL=postgresql://user:pass@host:5432/starpay BACKUP_DIR=/var/backups/starpay sh scripts/backup-db.sh
#
# Docker (database container from docker-compose.yml):
#   docker compose exec -T postgres pg_dump -U postgres -d starpay -Fc > starpay-$(date +%F).dump
#
# Restore into an EMPTY database (test this regularly):
#   createdb starpay_restore && pg_restore --no-owner -d starpay_restore starpay-YYYY-MM-DD_HHMMSS.dump
#
# SAF-T export files live in SAFT_STORAGE_DIR (the starpay_saft_exports volume); back that up too.
set -eu

: "${DATABASE_URL:?Set DATABASE_URL to the database to back up}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-35}"

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y-%m-%d_%H%M%S)"
FILE="$BACKUP_DIR/starpay-$STAMP.dump"
TMP="$FILE.partial"

pg_dump --format=custom --compress=9 --no-owner --file="$TMP" "$DATABASE_URL"
# Only a dump that pg_restore can read counts as a backup.
pg_restore --list "$TMP" > /dev/null
mv "$TMP" "$FILE"
echo "Backup written: $FILE ($(du -h "$FILE" | cut -f1))"
# Reports the verified backup to System Health in the platform console. A failure here never fails the backup.
psql "$DATABASE_URL" -q -c "INSERT INTO platform_job_runs(job,status,duration_ms) VALUES ('backup','completed',0)" ||
  echo "The backup is fine, but could not be recorded for System Health" >&2

find "$BACKUP_DIR" -name 'starpay-*.dump' -type f -mtime +"$BACKUP_RETENTION_DAYS" -print -delete
