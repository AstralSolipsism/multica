package daemon

import (
	"context"
	"maps"

	"github.com/multica-ai/multica/server/pkg/agent"
)

// thinkingTag carries the run's resolved thinking level to the transcript
// tagger. It lives on the task context, so the fresh-session retry tags with
// the same level as the first attempt.
type thinkingTag struct {
	level  string
	tagged bool
}

type thinkingTagKey struct{}

// withThinkingLevel attaches the level a run will inject, after the catalog
// checks settled it; empty means the runtime default and tags nothing.
func withThinkingLevel(ctx context.Context, level string) context.Context {
	return context.WithValue(ctx, thinkingTagKey{}, &thinkingTag{level: level})
}

// tagThinkingMessage stamps metadata.thinking on the run's first transcript
// message and every thinking message: {mode: "fixed", level}. The transcript
// badges read the tag straight off the raw message stream.
func tagThinkingMessage(ctx context.Context, msg agent.Message) agent.Message {
	tag, _ := ctx.Value(thinkingTagKey{}).(*thinkingTag)
	if tag == nil || tag.level == "" {
		return msg
	}
	switch msg.Type {
	case agent.MessageText, agent.MessageThinking:
		if msg.Content == "" {
			return msg
		}
	case agent.MessageToolUse, agent.MessageToolResult, agent.MessageError:
	default:
		return msg
	}
	if tag.tagged && msg.Type != agent.MessageThinking {
		return msg
	}
	tag.tagged = true
	msg.Metadata = maps.Clone(msg.Metadata)
	if msg.Metadata == nil {
		msg.Metadata = map[string]any{}
	}
	msg.Metadata["thinking"] = map[string]any{"mode": "fixed", "level": tag.level}
	return msg
}
