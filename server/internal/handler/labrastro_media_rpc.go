package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"

	"github.com/multica-ai/multica/server/internal/daemonws"
)

func (h *Handler) rpcMediaHTTP(ctx context.Context, identity daemonws.ClientIdentity, body json.RawMessage, handler http.HandlerFunc) (int, json.RawMessage, error) {
	var request struct {
		RuntimeID string `json:"runtime_id"`
	}
	if len(body) > 64<<10 || json.Unmarshal(body, &request) != nil {
		return http.StatusBadRequest, nil, fmt.Errorf("invalid media request")
	}
	if !slices.Contains(identity.RuntimeIDs, request.RuntimeID) {
		return http.StatusNotFound, nil, fmt.Errorf("runtime not in connection scope")
	}
	return h.rpcDaemonHTTP(ctx, identity, body, handler)
}
