package daemon

import (
	"context"
	"maps"
	"reflect"
	"testing"

	"github.com/multica-ai/multica/server/pkg/agent"
)

// The fixed-level badge reads metadata.thinking off the raw message stream:
// the run's first transcript message and every thinking message carry the
// level, nothing else does, and a run on the runtime default carries no tag.
func TestTagThinkingMessage(t *testing.T) {
	t.Parallel()
	existing := map[string]any{"request_id": "req-1"}
	messages := []agent.Message{
		{Type: agent.MessageStatus, Metadata: existing},                   // not a transcript message: skipped, never "first"
		{Type: agent.MessageText, Content: "working", Metadata: existing}, // the run's first message
		{Type: agent.MessageToolUse},                                      // a later message of the run
		{Type: agent.MessageThinking},                                     // empty thinking carries nothing
		{Type: agent.MessageThinking, Content: "why"},                     // every thinking message
	}
	want := []bool{false, true, false, false, true}

	ctx := withThinkingLevel(context.Background(), "high")
	for i, msg := range messages {
		thinking, tagged := tagThinkingMessage(ctx, msg).Metadata["thinking"]
		if tagged != want[i] {
			t.Fatalf("message %d (%s) tagged = %v, want %v", i, msg.Type, tagged, want[i])
		}
		if tagged && !reflect.DeepEqual(thinking, map[string]any{"mode": "fixed", "level": "high"}) {
			t.Fatalf("message %d thinking = %+v", i, thinking)
		}
	}
	if !maps.Equal(existing, map[string]any{"request_id": "req-1"}) {
		t.Fatalf("tagging mutated the source metadata: %v", existing)
	}

	for name, ctx := range map[string]context.Context{
		"runtime default": withThinkingLevel(context.Background(), ""),
		"no level":        context.Background(),
	} {
		if got := tagThinkingMessage(ctx, agent.Message{Type: agent.MessageText, Content: "x"}); got.Metadata != nil {
			t.Fatalf("%s: tagged %v", name, got.Metadata)
		}
	}
}
