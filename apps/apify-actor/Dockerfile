# syntax=docker/dockerfile:1
# Build from the monorepo root (dockerContextDir in .actor/actor.json).
#   docker build -f apps/apify-actor/Dockerfile .
FROM apify/actor-node:20 AS builder

ARG ACTOR_PATH_IN_DOCKER_CONTEXT=apps/apify-actor
WORKDIR /repo

RUN corepack enable && corepack prepare pnpm@9.15.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json turbo.json ./
COPY packages/core/package.json packages/core/
COPY packages/scanners/package.json packages/scanners/
COPY packages/ahoybuoy/package.json packages/ahoybuoy/
COPY packages/buoy-design/package.json packages/buoy-design/
COPY apps/cli/package.json apps/cli/
COPY apps/apify-actor/package.json apps/apify-actor/

# The Apify base image sets NODE_ENV=production; TypeScript is a devDependency.
RUN NODE_ENV=development pnpm install --frozen-lockfile

COPY packages/core packages/core
COPY packages/scanners packages/scanners
COPY apps/cli apps/cli
COPY apps/apify-actor apps/apify-actor

RUN pnpm --filter @buoy-design/core build \
 && pnpm --filter @buoy-design/scanners build \
 && pnpm --filter @buoy-design/cli build \
 && pnpm --filter @buoy-design/apify-actor build \
 && rm -rf node_modules apps/*/node_modules packages/*/node_modules \
 && NODE_ENV=production pnpm install --frozen-lockfile --prod

FROM apify/actor-node:20

ARG ACTOR_PATH_IN_DOCKER_CONTEXT=apps/apify-actor
WORKDIR /repo

RUN apk add --no-cache git ca-certificates

COPY --from=builder /repo /repo

ENV NODE_ENV=production
WORKDIR /repo/apps/apify-actor
CMD ["node", "dist/main.js"]
