package seatcapacity

import (
	"crypto/sha256"
	"encoding/binary"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// defaultWorkspaceLockNamespace is the key space seat-capacity locking has
// always run under; running deployments must keep coordinating on it.
const defaultWorkspaceLockNamespace = "multica-seat-capacity:"

// WorkspaceLockerOptions names the advisory-lock key space and the cooldown a
// locker runs with. An empty namespace falls back to the seat-capacity key
// space; the cooldown is taken as given, so callers that need one set it
// explicitly — seat capacity's default constructor passes the 75ms its Cloud
// peer expects, folder writes pass none.
type WorkspaceLockerOptions struct {
	// Namespace prefixes the lock key: two lockers with different namespaces
	// never block each other, however they share one pool.
	Namespace string
	// Cooldown waits before the locked session is released, spacing calls
	// that a rate-limited peer must not see back to back. Zero releases
	// immediately.
	Cooldown time.Duration
}

// postgresWorkspaceLocker serializes calls for one workspace across API
// replicas. It pins a PostgreSQL session because advisory locks are
// session-scoped; returning the connection before unlock would leak the lock
// into an unrelated pool borrower.

// NewWorkspaceLockerWithOptions returns a locker under its own key space and
// cooldown; a nil pool yields a nil locker, for a router built without one.
func NewWorkspaceLockerWithOptions(pool *pgxpool.Pool, opts WorkspaceLockerOptions) WorkspaceLocker {
	if pool == nil {
		return nil
	}
	if opts.Namespace == "" {
		opts.Namespace = defaultWorkspaceLockNamespace
	}
	slotCount := int(pool.Config().MaxConns / workspaceLockPoolFraction)
	if slotCount < 1 {
		slotCount = 1
	}
	if slotCount > maxWorkspaceLockConnections {
		slotCount = maxWorkspaceLockConnections
	}
	return &postgresWorkspaceLocker{
		pool:       pool,
		opts:       opts,
		localLocks: make(map[uuid.UUID]*localWorkspaceLock),
		slots:      make(chan struct{}, slotCount),
	}
}

// workspaceAdvisoryLockKey derives the lock key from the parsed workspace
// UUID, so every spelling of one workspace id shares one key under the
// namespace.
func workspaceAdvisoryLockKey(namespace string, workspaceID uuid.UUID) int64 {
	sum := sha256.Sum256(append([]byte(namespace), workspaceID[:]...))
	return int64(binary.BigEndian.Uint64(sum[:8]))
}
