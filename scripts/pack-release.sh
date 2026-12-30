#!/usr/bin/env bash
# Packs a built Lumey into dist-release/. Run "npm run build" first.
# The server needs the shared package and the lockfile, so its download holds the same
# workspace layout as the repository, without the sources. RELEASE.md inside says how to run it.
set -euo pipefail
cd "$(dirname "$0")/.."
tag="${1:?usage: scripts/pack-release.sh <version tag>}"
name="lumey-server-$tag"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p dist-release "$stage/$name"

# npm wants the package.json of every workspace that the lockfile names.
tar -cf - package.json package-lock.json LICENSE NOTICE \
  shared/package.json shared/dist \
  backend/package.json backend/dist backend/prisma backend/.env.example \
  frontend/package.json frontend/dist \
  sdk/package.json | tar -xf - -C "$stage/$name"

cat > "$stage/$name/RELEASE.md" <<EOF
# Lumey $tag, ready built

You need Node.js 22 or newer, git, bash and a PostgreSQL 14 or newer. For one computer, the
quick start in the repository is easier: it also prepares the database and your account.

1. Copy backend/.env.example to backend/.env. Set DATABASE_URL and the two JWT secrets.
2. npm ci --omit=dev --workspace=shared --workspace=backend --include-workspace-root
3. cd backend && npx prisma generate && npx prisma migrate deploy
4. Only the first time, still in backend. The second line prints your password once:
   LOAD_SEED_DATA=false node dist/seed/index.js
   node dist/cli/bootstrap-super-admin.js you@example.com "Your Name"
5. LUMEY_WEB_DIR=../frontend/dist node dist/index.js
EOF

tar -czf "dist-release/$name.tar.gz" -C "$stage" "$name"
tar -czf "dist-release/lumey-frontend-$tag.tar.gz" -C frontend dist
ls -l dist-release
