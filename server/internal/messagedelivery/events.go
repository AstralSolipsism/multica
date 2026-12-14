package messagedelivery

import (
	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	decideRuns uint32 = 1 << iota
	decideInbox
	decideActivity
	decideComments
	decideAll = decideRuns | decideInbox | decideActivity | decideComments
)

// SubscribeEvents wires persisted-source events to the decision loop. Handlers
// only signal a buffered channel, so publishing never waits on database work.
// Wakeups are latency hints: compensation recovers lost or coalesced events
// from persisted rows, including a crash before the decision was inserted.
func (s *Service) SubscribeEvents(bus *events.Bus) {
	for eventType, source := range map[string]uint32{
		protocol.EventAutopilotRunDone: decideRuns,
		protocol.EventInboxNew:         decideInbox,
		protocol.EventActivityCreated:  decideActivity,
		protocol.EventCommentCreated:   decideComments,
	} {
		bus.Subscribe(eventType, func(events.Event) { s.notifyDecide(source) })
	}
}
