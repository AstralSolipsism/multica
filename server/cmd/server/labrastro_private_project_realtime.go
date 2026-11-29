package main

import (
	"encoding/json"
	"fmt"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/extension"
	"github.com/multica-ai/multica/server/internal/util"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// canonicalProjectID normalizes the text an event payload spells a project id
// with into the database's canonical form, the one the private-audience map is
// keyed by: payloads echo their producer's spelling, which pgx accepts in more
// shapes than the database returns. ok is false when the text names no UUID at
// all.
func canonicalProjectID(id string) (string, bool) {
	uid, err := util.ParseUUID(id)
	if err != nil {
		return id, false
	}
	return util.UUIDToString(uid), true
}

// declaredProjectID reports whether the payload names its project the way a
// RegisterProjectEvent declaration promises — a top-level project_id string
// holding a UUID — and returns that id in canonical form.
func declaredProjectID(payload any) (string, bool) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", false
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil {
		return "", false
	}
	v, ok := top["project_id"]
	if !ok {
		return "", false
	}
	var s *string
	if json.Unmarshal(v, &s) != nil || s == nil || *s == "" {
		return "", false
	}
	return canonicalProjectID(*s)
}

func resolveDeclaredProjectEvent(e events.Event) (string, error) {
	// A package-declared project event must name its project outright, as a
	// UUID string in its payload — a missing, null, non-string or unparseable
	// project_id cannot be scoped, and the whole workspace is the wrong
	// audience to fall back to. Checked before any audience is consulted,
	// including the no-private-projects shortcut below.
	var declaredID string
	if extension.IsProjectEvent(e.Type) {
		var ok bool
		declaredID, ok = declaredProjectID(e.Payload)
		if !ok {
			return "", fmt.Errorf("project event %s does not name a project by a UUID string", e.Type)
		}
	}
	return declaredID, nil
}

func declaredProjectAudience(ws workspaceAudience, declaredID string) ([]string, bool, error) {
	// The validated id is the whole audience decision for a declared
	// project event: it is already canonical, so the member map answers
	// directly and no reference extraction runs.
	projectMembers, ok := ws.projects[declaredID]
	if !ok {
		return nil, false, nil
	}
	return projectMembers, true, nil
}

func isLabrastroProjectEvent(eventType string) bool {
	switch eventType {
	case protocol.EventProjectEngineeringUpdated, protocol.EventProjectBaselineChanged, protocol.EventProjectBaselineCommentChanged:
		return true
	}
	return false
}

func tipEventIssueID(tip map[string]json.RawMessage, str func(map[string]json.RawMessage, string) (string, bool)) string {
	id, _ := str(tip, "issue_id")
	return id
}
