# --- Build stage ---
# Bookworm (not alpine) so builder and runtime share one libc family; official
# golang bookworm images already include git.
FROM golang:1.27.4-bookworm AS builder
ARG GOPROXY=https://proxy.golang.org,direct

WORKDIR /src

# Cache dependencies
COPY server/go.mod server/go.sum ./server/
RUN cd server && go mod download

# Copy server source
COPY server/ ./server/

# Build all binaries in one go invocation so shared packages compile once and in
# parallel. The Go build cache lives in a BuildKit cache mount, so it persists
# across builds on the same builder even though changes to server/ sources or the
# VERSION build-arg invalidate this layer. Modules stay in the go mod download
# layer above (no cache mount there): GHA layer caching in the release workflow
# does not save cache mounts, so mounting the module cache would make CI
# re-download every module on each run.
#
# One -ldflags for all binaries: -X is a no-op for binaries that don't declare
# main.version / main.commit / main.buildCommit / main.date (cmd/server and
# cmd/multica do).
ARG VERSION
ARG COMMIT
ARG DATE
RUN test -n "$VERSION" && test -n "$COMMIT" && test -n "$DATE"
RUN --mount=type=cache,target=/root/.cache/go-build \
    cd server && CGO_ENABLED=0 go build -trimpath \
      -ldflags "-s -w -X main.version=${VERSION} -X main.commit=${COMMIT} -X main.buildCommit=${COMMIT} -X main.date=${DATE}" \
      -o bin/ \
      ./cmd/server ./cmd/multica ./cmd/migrate ./cmd/maintenance \
      ./cmd/backfill_task_usage_hourly ./cmd/backfill_codex_usage_cache \
      ./cmd/agent_secrets ./cmd/rekey_secrets ./cmd/reset_two_factor && \
    go version -m bin/* > bin/go-build-info.txt

# Install only the locked, in-memory LikeC4 compiler for the API.
FROM node:24-bookworm-slim AS c4
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV npm_config_registry=$NPM_REGISTRY
WORKDIR /app
COPY server/package*.json ./
RUN npm ci --ignore-scripts --omit=dev

# --- Runtime stage ---
FROM debian:bookworm-slim AS runner

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 tzdata && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ARG VERSION
ARG COMMIT
ARG DATE
LABEL org.opencontainers.image.source="https://github.com/AstralSolipsism/multica" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$COMMIT \
      org.opencontainers.image.created=$DATE

COPY --from=c4 /usr/local/bin/node /usr/local/bin/node
COPY --from=c4 /app/node_modules ./node_modules
COPY --from=builder /src/server/bin/server .
COPY --from=builder /src/server/bin/multica .
COPY --from=builder /src/server/bin/migrate .
COPY --from=builder /src/server/bin/maintenance .
COPY --from=builder /src/server/bin/backfill_task_usage_hourly .
COPY --from=builder /src/server/bin/backfill_codex_usage_cache .
COPY --from=builder /src/server/bin/agent_secrets .
COPY --from=builder /src/server/bin/rekey_secrets .
COPY --from=builder /src/server/bin/go-build-info.txt .
COPY --from=builder /src/server/bin/reset_two_factor .
COPY server/migrations/ ./migrations/
COPY LICENSE NOTICE ./
# /app is the server root (/app/server is the server binary), so the ee
# LICENSE sits at ee/LICENSE, as it does under server/ in the repository.
COPY server/ee/LICENSE ./ee/LICENSE
COPY docker/entrypoint.sh .
RUN sed -i 's/\r$//' entrypoint.sh && chmod +x entrypoint.sh && \
    sha256sum server multica migrate maintenance backfill_task_usage_hourly backfill_codex_usage_cache agent_secrets rekey_secrets reset_two_factor \
      LICENSE NOTICE ee/LICENSE entrypoint.sh go-build-info.txt migrations/* > checksums.txt

EXPOSE 8080

ENTRYPOINT ["./entrypoint.sh"]
