# Multi-stage Dockerfile for the Lumey backend in a monorepo
# Build context should be the repository root
# Node 24 is the current LTS (Node 20 stopped getting security fixes in April 2026).
# slim (Debian) for Prisma/OpenSSL compatibility.

FROM node:24-slim AS builder

# Install OpenSSL for Prisma
RUN apt-get update -y && apt-get install -y openssl ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy root workspace files
COPY package.json package-lock.json tsconfig.base.json ./

# Copy workspace package.json files
COPY shared/package.json ./shared/
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
COPY sdk/package.json ./sdk/

# `npm ci` installs exactly what the lockfile says and fails if it is out of date;
# `npm install` could pull newer, untested versions into a release.
RUN npm ci --workspace=shared --workspace=backend --include-workspace-root

# Copy source code
COPY shared ./shared
COPY backend ./backend

# Build shared first, then generate Prisma client, then build backend
RUN npm run build --workspace=shared
RUN cd backend && npx prisma generate
RUN npm run build --workspace=backend

# Drop build tools and test libraries: less to download, less to attack.
RUN npm prune --omit=dev --workspace=shared --workspace=backend --include-workspace-root

# Production stage
FROM node:24-slim AS runner

# OpenSSL for Prisma; git because agent runs clone, branch, commit and push with it.
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl ca-certificates git && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# COPY with --chown so the node user can read+write everything we copy.
# Without this, files land owned by root (Docker default) and our boot
# code (`ensureUploadsDirectory` → mkdir at runtime) fails with EACCES
# the moment we drop to USER node below.
COPY --chown=node:node --from=builder /app/package.json /app/package-lock.json /app/tsconfig.base.json ./
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/backend/node_modules ./backend/node_modules
COPY --chown=node:node --from=builder /app/shared/package.json ./shared/
COPY --chown=node:node --from=builder /app/shared/dist ./shared/dist
COPY --chown=node:node --from=builder /app/backend/package.json ./backend/
COPY --chown=node:node --from=builder /app/backend/dist ./backend/dist
COPY --chown=node:node --from=builder /app/backend/prisma ./backend/prisma

# Pre-create the uploads directory so `ensureUploadsDirectory()` doesn't
# need to mkdir under /app/backend at boot. Owned by node so the runtime
# user can write into it (CMS uploads land here today, until R2/S3
# durable-storage wiring lands — see docs/DEPLOYMENT.md §file-storage).
RUN mkdir -p /app/backend/uploads/cms && chown -R node:node /app/backend/uploads

WORKDIR /app/backend

# Drop root before starting the process. The base node image ships a
# `node` user for exactly this purpose. QA H-L4: previously the
# container ran as root, which is a defense-in-depth gap (any RCE
# escalates to root inside the container).
#
# Bug fix: PR #52 introduced this without --chown on the COPYs above,
# which broke boot — `mkdir` for the uploads directory failed with
# EACCES under the unprivileged user. Hotfix: chown everything we copy
# to node:node, plus pre-create the uploads dir.
USER node

ENV NODE_ENV=production

EXPOSE 3000

# "Is the process answering", not "is the database up": restarting the container
# does not fix a database, and would interrupt every agent run.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "dist/index.js"]
