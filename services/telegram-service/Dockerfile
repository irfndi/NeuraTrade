# syntax=docker/dockerfile:1

FROM oven/bun:1.5.0-alpine AS builder

WORKDIR /app

# Copy package files
COPY package.json bun.lock ./
# Skip lifecycle scripts: the prepare hook runs `effect-tsgo patch --oxlint`,
# which patches dev-only toolchain binaries and fails on Alpine's musl libc.
# It is not needed for the `bun build` bundle produced below.
RUN bun install --frozen-lockfile --ignore-scripts

# Copy source and build
COPY . .
RUN bun run build:bun

# Final stage
FROM oven/bun:1.5.0-alpine

# Run as non-root bun user
USER bun

WORKDIR /app

# Copy built artifacts only: `bun build` emits a single self-contained
# dist/index.js (verified: boots with no node_modules), so the runtime
# image ships no dependencies — previously the full node_modules
# (incl. devDependencies: typescript, oxlint, tsgo) was copied in.
COPY --chown=bun:bun --from=builder /app/dist ./dist
COPY --chown=bun:bun package.json ./

EXPOSE 3002

CMD ["bun", "run", "./dist/index.js"]
