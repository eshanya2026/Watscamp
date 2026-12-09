#!/usr/bin/env bash
set -euo pipefail

# Sync local APH Connect (watscamp) MongoDB + uploaded media files to VPS.
# Usage:
#   ./scripts/sync-local-to-vps.sh <vps_user@vps_ip> [remote_project_dir]
# Example:
#   ./scripts/sync-local-to-vps.sh root@179.67.196.81 /opt/watscamp

VPS_HOST="${1:-}"
REMOTE_DIR="${2:-/root/watscamp}"
LOCAL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL_MONGO_CONTAINER="${LOCAL_MONGO_CONTAINER:-watscamp-mongo}"
REMOTE_MONGO_CONTAINER="${REMOTE_MONGO_CONTAINER:-watscamp-mongo}"
MONGO_PORT="${MONGO_PORT:-3006}"
DB_NAME="${DB_NAME:-mapims_watscamp}"

if [[ -z "$VPS_HOST" ]]; then
  echo "Usage: $0 <vps_user@vps_ip> [remote_project_dir]"
  echo "Example: $0 root@179.67.196.81 /opt/watscamp"
  exit 1
fi

STAMP="$(date +%Y%m%d_%H%M%S)"
TMP_DIR="$(mktemp -d)"
DUMP_FILE="${TMP_DIR}/watscamp_db_${STAMP}.archive.gz"
UPLOADS_FILE="${TMP_DIR}/watscamp_uploads_${STAMP}.tar.gz"

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo "[1/4] Dumping local MongoDB (${DB_NAME}) from container ${LOCAL_MONGO_CONTAINER}..."
docker exec "$LOCAL_MONGO_CONTAINER" mongodump \
  --port "$MONGO_PORT" \
  --db "$DB_NAME" \
  --archive \
  --gzip > "$DUMP_FILE"
echo "      Database dump size: $(du -h "$DUMP_FILE" | cut -f1)"

HAS_UPLOADS=0
if [[ -d "${LOCAL_DIR}/backend/uploads" ]] && [[ -n "$(ls -A "${LOCAL_DIR}/backend/uploads" 2>/dev/null || true)" ]]; then
  echo "[2/4] Archiving local backend/uploads..."
  tar -czf "$UPLOADS_FILE" -C "${LOCAL_DIR}/backend" uploads
  echo "      Uploads archive size: $(du -h "$UPLOADS_FILE" | cut -f1)"
  HAS_UPLOADS=1
else
  echo "[2/4] No files in backend/uploads, skipping media archive."
fi

echo "[3/4] Uploading archive(s) to ${VPS_HOST}:/tmp/ ..."
scp "$DUMP_FILE" "${VPS_HOST}:/tmp/watscamp_db_${STAMP}.archive.gz"
if [[ "$HAS_UPLOADS" -eq 1 ]]; then
  scp "$UPLOADS_FILE" "${VPS_HOST}:/tmp/watscamp_uploads_${STAMP}.tar.gz"
fi

echo "[4/4] Restoring database & uploads on VPS (${VPS_HOST})..."
ssh "$VPS_HOST" bash -s <<EOF
set -euo pipefail
echo "Restoring MongoDB ${DB_NAME} into ${REMOTE_MONGO_CONTAINER}..."
cat "/tmp/watscamp_db_${STAMP}.archive.gz" | docker exec -i "${REMOTE_MONGO_CONTAINER}" mongorestore \
  --port "${MONGO_PORT}" \
  --drop \
  --gzip \
  --archive

rm -f "/tmp/watscamp_db_${STAMP}.archive.gz"

if [[ "${HAS_UPLOADS}" -eq 1 && -f "/tmp/watscamp_uploads_${STAMP}.tar.gz" ]]; then
  mkdir -p "${REMOTE_DIR}/backend"
  tar -xzf "/tmp/watscamp_uploads_${STAMP}.tar.gz" -C "${REMOTE_DIR}/backend"
  rm -f "/tmp/watscamp_uploads_${STAMP}.tar.gz"
  echo "Restored backend/uploads into ${REMOTE_DIR}/backend/uploads"
fi

echo "Done! Verifying counts on VPS MongoDB:"
docker exec "${REMOTE_MONGO_CONTAINER}" mongosh --port "${MONGO_PORT}" --quiet --eval "
  const d = db.getSiblingDB('${DB_NAME}');
  printjson({
    employees: d.employees.countDocuments(),
    users: d.users.countDocuments(),
    campaigns: d.campaigns.countDocuments(),
    runs: d.campaignruns.countDocuments(),
    recipients: d.runrecipients.countDocuments()
  });
"
EOF

echo "Local data successfully imported to ${VPS_HOST}!"

