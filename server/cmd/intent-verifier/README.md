# Intent verifier

Build with `go build ./cmd/intent-verifier` from `server/`. Run the binary in the trusted Linux execution environment under its existing supervisor and resource limits. The API continues to claim checks, validate evidence and write results. The verifier needs no platform credentials, database connection or agent binding.

Set `MULTICA_INTENT_SOCKET` to an absolute Unix socket path on each side. Use a fresh directory owned by the service account with mode `0700`. Mount this directory read-only in the API with matching UID access. Keep it outside agent workspaces and product sandboxes. Access to the directory authorizes tool use and determines which verifier the API trusts.

The verifier binds the socket with mode `0600`. After a crash it reclaims a stale socket only when the connection is refused. A live listener, symlink or ordinary file prevents startup. Allow 15 seconds for shutdown so the verifier can clean up active containers.

Configure the following **only on the verifier**.

- Install Java 17 and set `VDMJ_JAR` to the absolute path of the pinned VDMJ 4.7.0 jar. Models with interleavings also use Node 24 and Quint 0.35.1 on PATH.
- For BR-4 replay, install Git and Podman on a cgroup v2 host with the CPU, memory and PIDs controllers delegated to the execution account. Set `MULTICA_INTENT_MIRRORS` to the absolute root of the pre-provisioned bare mirrors. Each mirror lives at `<workspace UUID>/<project UUID>/<lowercase hex SHA-256 of owner/repo>` under that root.
- Set `MULTICA_INTENT_IMAGE` to a locally installed image pinned by digest. It must supply the Go toolchain and offline module cache for the pinned commit, PostgreSQL server tools, a shell, tar and coreutils for UID 65534. Replay uses a disposable tmpfs and no network.

When the runtime is unreachable, checks record `unverified`. Restore the socket and tools, then repeat the investigation or delivery event. Restart the verifier after repairing mirrors or a faulty installation. A restart alone retries failed attempts on the next event. A changed evaluator triggers a new verdict using existing observations when the collection inputs still match. Read-only requests never launch verification.
