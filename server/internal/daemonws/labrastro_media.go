package daemonws

import (
	"encoding/json"
	"log/slog"

	"github.com/oklog/ulid/v2"

	"github.com/multica-ai/multica/server/internal/realtime"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// daemon:media_available wakeup (OL-1922): a claimable media job wakes the
// workspace's media workers now instead of on their idle backoff poll. The
// hub broadcasts by workspace, exactly like the runtime-profile refresh.

// NotifyMediaAvailable asks the media workers of every daemon connected to
// workspaceID to claim now.
func (h *Hub) NotifyMediaAvailable(workspaceID string) {
	if h == nil || workspaceID == "" {
		return
	}
	h.notifyWorkspaceFrame(workspaceID, mediaAvailableFrame(workspaceID), "")
}

// NotifyMediaAvailable delivers the hint locally and, when Redis is
// configured, publishes it so the API node holding each daemon's WebSocket
// delivers it too.
func (n *RelayNotifier) NotifyMediaAvailable(workspaceID string) {
	if workspaceID == "" {
		return
	}
	frame := mediaAvailableFrame(workspaceID)
	eventID := ulid.Make().String()
	if n.local != nil {
		n.local.notifyWorkspaceFrame(workspaceID, frame, eventID)
	}
	if n.relay == nil {
		return
	}
	if err := n.relay.PublishWithID(realtime.ScopeDaemonRuntime, workspaceID, "", frame, eventID); err != nil {
		M.WakeupPublishErrors.Add(1)
		slog.Warn("daemon websocket media wakeup publish failed", "error", err, "workspace_id", workspaceID)
		return
	}
	M.WakeupPublishedTotal.Add(1)
}

// deliverMediaAvailable handles a relayed frame on the node that holds the
// daemon connections of the workspace named in the payload.
func (h *Hub) deliverMediaAvailable(payload json.RawMessage, frame []byte, eventID string) {
	var p protocol.MediaAvailablePayload
	if err := json.Unmarshal(payload, &p); err != nil || p.WorkspaceID == "" {
		slog.Debug("daemon websocket relay: invalid media_available payload", "error", err, "event_id", eventID)
		M.WakeupDeliveredMiss.Add(1)
		return
	}
	delivered, deduped := h.notifyWorkspaceFrame(p.WorkspaceID, frame, eventID)
	if delivered {
		M.WakeupDeliveredHit.Add(1)
	} else if !deduped {
		M.WakeupDeliveredMiss.Add(1)
	}
}

// mediaAvailableFrame builds one hint frame; the payload is a fixed struct,
// so marshaling cannot fail and a nil frame is never produced.
func mediaAvailableFrame(workspaceID string) []byte {
	data, err := json.Marshal(protocol.Message{
		Type:    protocol.EventDaemonMediaAvailable,
		Payload: mustMarshalRaw(protocol.MediaAvailablePayload{WorkspaceID: workspaceID}),
	})
	if err != nil {
		M.WakeupPublishErrors.Add(1)
		return nil
	}
	return data
}
