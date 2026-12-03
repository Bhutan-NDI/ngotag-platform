#!/bin/sh
# Marks the NDI root account in one environment, since the seed never runs on deployed databases.
# Usage: mark_ndi_root_account.sh <LIBPQ_URL> <ROOT_USER_ID>
# psql rejects Prisma-only parameters such as ?schema= or connection_limit, so pass a plain libpq URL.
set -eu

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <LIBPQ_URL> <ROOT_USER_ID>" >&2
  echo "LIBPQ_URL is a plain postgresql:// URL without Prisma parameters such as ?schema=." >&2
  exit 1
fi

DB_URL=$1
ROOT_USER_ID=$2

# Only a UUID is accepted, which also keeps the value safe to place in the SQL below.
if ! echo "$ROOT_USER_ID" | grep -Eq '^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$'; then
  echo "ROOT_USER_ID must be a user ID (UUID)." >&2
  exit 1
fi

FOUND=$(psql "$DB_URL" -v ON_ERROR_STOP=1 -tAc "SELECT count(*) FROM \"user\" WHERE id = '$ROOT_USER_ID';")
if [ "$FOUND" != "1" ]; then
  echo "No user with ID $ROOT_USER_ID. Nothing changed." >&2
  exit 1
fi

echo "Root account before:"
psql "$DB_URL" -v ON_ERROR_STOP=1 -c "SELECT id, email FROM \"user\" WHERE \"isRootAccount\";"

# Clear any previous root first, in the same transaction, because the unique index allows only one.
psql "$DB_URL" -v ON_ERROR_STOP=1 <<SQL
BEGIN;
UPDATE "user" SET "isRootAccount" = false WHERE "isRootAccount" AND id <> '$ROOT_USER_ID';
UPDATE "user" SET "isRootAccount" = true WHERE id = '$ROOT_USER_ID';
COMMIT;
SQL

echo "Root account after:"
psql "$DB_URL" -v ON_ERROR_STOP=1 -c "SELECT id, email FROM \"user\" WHERE \"isRootAccount\";"
