package main

import (
	"context"
	"math/rand/v2"
	"testing"
	"time"
)

func TestIssueBaselineBindingMultiIndexMigrationRunsOutsideTransaction(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	admin := openTestPool(t)
	schema := createScratchSchema(t, ctx, admin, "issue_baseline_binding_")
	pool := openTestPoolWithSearchPath(t, schema)
	opts := runOptions{
		Direction:             "up",
		SchemaMigrationsTable: schema + ".schema_migrations",
		AdvisoryLockKey:       int64(rand.Uint64()&0x7fffffffffffffff) | 1,
		Hooks:                 hooksForDirection("up"),
	}
	for _, version := range []string{"9091_labrastro_issue_baseline_clause_bindings", "9092_labrastro_issue_baseline_clause_binding_index"} {
		opts.Files = realMigrationFiles(t, []string{version}, "up")
		if err := runMigrations(ctx, pool, opts); err != nil {
			t.Fatalf("apply %s: %v", version, err)
		}
	}
	for _, index := range []string{"idx_issue_baseline_clause_binding", "idx_issue_baseline_clause_binding_reverse"} {
		assertIndexReadyAndValid(t, pool, schema, index, true)
	}
}
