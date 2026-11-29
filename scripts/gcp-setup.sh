#!/usr/bin/env bash
# Creates a Google Cloud project with a Firestore Native database and a
# service-account key, then wires the key into the provisioner env file.
#
# Requires: gcloud authenticated as a user who can create projects
#           (`gcloud auth login`).
#
#   ./scripts/gcp-setup.sh [project-id]
#
# Prints the key path. Idempotent: an existing project, database, service
# account or key is reused.

set -euo pipefail

PROJECT="${1:-}"
LOCATION="${PIXIE_FIRESTORE_LOCATION:-us-west1}"
SA_NAME="pixie-license"
SA_DISPLAY="pixieBDSm licence service"
KEY_DIR="${HOME}/Downloads"
ENV_FILE="${PIXIE_SETUP_ENV:-${HOME}/.pixie-setup.env}"

say() { printf '  %s\n' "$*"; }

command -v gcloud >/dev/null || { echo "gcloud is not installed"; exit 1; }
ACCOUNT="$(gcloud config get-value account 2>/dev/null || true)"
if [ -z "$ACCOUNT" ] || [ "$ACCOUNT" = "(unset)" ]; then
  echo "not signed in: run 'gcloud auth login' first"
  exit 1
fi
say "account ${ACCOUNT}"

if [ -z "$PROJECT" ]; then
  PROJECT="pixie-license-$(openssl rand -hex 3)"
fi
say "project ${PROJECT}"

if gcloud projects describe "$PROJECT" >/dev/null 2>&1; then
  say "project exists"
else
  gcloud projects create "$PROJECT" --name="pixieBDSm licence" >/dev/null
  say "project created"
fi
gcloud config set project "$PROJECT" >/dev/null

say "enabling firestore.googleapis.com"
gcloud services enable firestore.googleapis.com --project="$PROJECT" >/dev/null

if gcloud firestore databases describe --database="(default)" --project="$PROJECT" >/dev/null 2>&1; then
  say "database exists"
else
  say "creating Firestore Native database in ${LOCATION}"
  gcloud firestore databases create \
    --database="(default)" \
    --location="$LOCATION" \
    --type=firestore-native \
    --project="$PROJECT" >/dev/null
fi

if gcloud iam service-accounts describe "${SA_NAME}@${PROJECT}.iam.gserviceaccount.com" --project="$PROJECT" >/dev/null 2>&1; then
  say "service account exists"
else
  gcloud iam service-accounts create "$SA_NAME" \
    --display-name="$SA_DISPLAY" \
    --project="$PROJECT" >/dev/null
  say "service account created"
fi

SA_EMAIL="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/datastore.user" \
  --condition=None >/dev/null
say "granted roles/datastore.user to ${SA_EMAIL}"

mkdir -p "$KEY_DIR"
KEY_FILE="${KEY_DIR}/pixie-firestore-${PROJECT}.json"
if [ -f "$KEY_FILE" ]; then
  say "key exists: ${KEY_FILE}"
else
  gcloud iam service-accounts keys create "$KEY_FILE" \
    --iam-account="$SA_EMAIL" \
    --project="$PROJECT" >/dev/null
  chmod 600 "$KEY_FILE"
  say "key written: ${KEY_FILE}"
fi

if [ -f "$ENV_FILE" ]; then
  if grep -q '^FIREBASE_SERVICE_ACCOUNT_JSON_FILE=' "$ENV_FILE"; then
    python3 - "$ENV_FILE" "$KEY_FILE" <<'PY'
import sys
path, key = sys.argv[1], sys.argv[2]
lines = open(path).read().split('\n')
out = []
for line in lines:
    if line.startswith('FIREBASE_SERVICE_ACCOUNT_JSON_FILE='):
        out.append(f'FIREBASE_SERVICE_ACCOUNT_JSON_FILE={key}')
    else:
        out.append(line)
open(path, 'w').write('\n'.join(out))
PY
  else
    printf '\nFIREBASE_SERVICE_ACCOUNT_JSON_FILE=%s\n' "$KEY_FILE" >> "$ENV_FILE"
  fi
  chmod 600 "$ENV_FILE"
  say "env file updated: ${ENV_FILE}"
fi

printf '\nproject  %s\ndatabase (default) %s\nkey      %s\n' "$PROJECT" "$LOCATION" "$KEY_FILE"
