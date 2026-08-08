# The image agent commands run inside when LUMEY_SANDBOX_MODE=container.
#
# It must carry the toolchain the agent's repo needs (node/npm/git here) and
# nothing else — no host credentials, no network config. The container runs
# read-only, non-root, with --network none and ALL caps dropped, so this only
# has to provide binaries.
#
# Build:
#   docker build -t lumey-sandbox:node20 docker/sandbox
FROM node:20-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
    && rm -rf /var/lib/apt/lists/*

# The sandbox runs as --user 1000:1000 against a read-only rootfs. npm/git
# need a writable HOME; /tmp is the tmpfs the sandbox always mounts.
ENV HOME=/tmp
ENV NPM_CONFIG_CACHE=/tmp/.npm

# git refuses to operate on a worktree owned by another uid (the bind mount
# is owned by the host user). The workspace is already isolated by the
# container boundary, so trusting it inside is safe.
RUN git config --system --add safe.directory '*'

WORKDIR /workspace
