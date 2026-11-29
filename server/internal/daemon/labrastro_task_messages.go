package daemon

import (
	"reflect"
	"strings"
	"time"
)

// pendingTaskMessage coalesces contiguous stream fragments with the same
// metadata. The drain keeps it under the same lock as the outgoing batch.
type pendingTaskMessage struct {
	content    strings.Builder
	kind       string
	metadata   map[string]any
	observedAt time.Time
}

func (p *pendingTaskMessage) needsSeal(kind string, metadata map[string]any) bool {
	return p.kind != "" && (p.kind != kind || !reflect.DeepEqual(p.metadata, metadata))
}

func (p *pendingTaskMessage) append(kind, content string, metadata map[string]any, observedAt time.Time) {
	if p.content.Len() == 0 {
		p.kind, p.metadata, p.observedAt = kind, metadata, observedAt
	}
	p.content.WriteString(content)
}

func (p *pendingTaskMessage) seal(seq int) TaskMessageData {
	row := TaskMessageData{
		Seq:       seq,
		Type:      p.kind,
		Metadata:  p.metadata,
		Content:   p.content.String(),
		CreatedAt: p.observedAt,
	}
	*p = pendingTaskMessage{}
	return row
}
