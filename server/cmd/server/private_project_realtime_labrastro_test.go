package main

import (
	"sort"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/extension"
	"github.com/multica-ai/multica/server/internal/realtime"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestRegisterListeners_PrivateProjectEventsReachOnlyItsAudienceLabrastro(t *testing.T) {
	want := []string{
		realtime.WorkspaceMemberScopeID(ppWorkspace, ppMember),
		realtime.WorkspaceMemberScopeID(ppWorkspace, ppShared),
	}
	sort.Strings(want)
	private := []events.Event{
		{Type: protocol.EventIssueTipCreated, Payload: map[string]any{"tip": map[string]any{"issue_id": ppSecretIssue, "line": "secret"}}},
		{Type: protocol.EventIssueTipUpdated, Payload: map[string]any{"tip": map[string]any{"issue_id": ppSecretIssue, "line": "secret"}}},
		{Type: protocol.EventProjectEngineeringUpdated, Payload: map[string]any{"project_id": ppPrivate}},
		{Type: protocol.EventProjectBaselineChanged, Payload: map[string]any{"project_id": ppPrivate}},
		{Type: protocol.EventProjectBaselineCommentChanged, Payload: map[string]any{"project_id": ppPrivate, "thread_id": "thread"}},
	}
	for _, e := range private {
		bus := events.New()
		fb := &fakeBroadcaster{}
		registerListeners(bus, fb, newPrivateProjectAudience(fakeAudienceQuerier{}))
		e.WorkspaceID = ppWorkspace
		bus.Publish(e)
		if len(fb.workspaceCalls) != 0 {
			t.Errorf("%s %v: broadcast to the whole workspace", e.Type, e.Payload)
		}
		if got := privateAudienceScopes(fb); len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
			t.Errorf("%s %v: delivered to %v, want %v", e.Type, e.Payload, got, want)
		}
	}

	public := []events.Event{
		{Type: protocol.EventIssueTipCreated, Payload: map[string]any{"tip": map[string]any{"issue_id": ppPublicIssue}}},
		{Type: protocol.EventIssueTipUpdated, Payload: map[string]any{"tip": map[string]any{"issue_id": ppPublicIssue}}},
		{Type: protocol.EventProjectEngineeringUpdated, Payload: map[string]any{"project_id": ppPublic}},
		{Type: protocol.EventProjectBaselineChanged, Payload: map[string]any{"project_id": ppPublic}},
		{Type: protocol.EventProjectBaselineCommentChanged, Payload: map[string]any{"project_id": ppPublic}},
	}
	for _, e := range public {
		bus := events.New()
		fb := &fakeBroadcaster{}
		registerListeners(bus, fb, newPrivateProjectAudience(fakeAudienceQuerier{}))
		e.WorkspaceID = ppWorkspace
		bus.Publish(e)
		if len(fb.workspaceCalls) != 1 {
			t.Errorf("%s %v: workspace broadcasts = %d, want 1", e.Type, e.Payload, len(fb.workspaceCalls))
		}
	}
}

func TestRegisterListeners_ExtensionProjectEventReachesOnlyItsAudienceLabrastro(t *testing.T) {
	const filed = "test_extension:filed"
	extension.RegisterProjectEvent(filed)

	publish := func(eventType, projectID string) *fakeBroadcaster {
		bus := events.New()
		fb := &fakeBroadcaster{}
		registerListeners(bus, fb, newPrivateProjectAudience(fakeAudienceQuerier{}))
		bus.Publish(events.Event{Type: eventType, WorkspaceID: ppWorkspace, Payload: map[string]any{"project_id": projectID, "folder_id": "f"}})
		return fb
	}

	want := []string{
		realtime.WorkspaceMemberScopeID(ppWorkspace, ppMember),
		realtime.WorkspaceMemberScopeID(ppWorkspace, ppShared),
	}
	sort.Strings(want)
	// The payload spells the project id however its producer did — a filing
	// event echoes the requester's own text — and the audience lookup must
	// see past the spelling to the members.
	fb := publish(filed, strings.ToUpper(ppPrivate))
	if got := privateAudienceScopes(fb); len(fb.workspaceCalls) != 0 || len(got) != 2 || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("uppercase private project id: workspace=%d delivered=%v, want only %v", len(fb.workspaceCalls), got, want)
	}
	if fb := publish(filed, strings.ToUpper(ppPublic)); len(fb.workspaceCalls) != 1 {
		t.Fatalf("uppercase public project id: workspace broadcasts = %d, want 1", len(fb.workspaceCalls))
	}
	// A declared project event that does not name its project by a UUID
	// string — the id missing, null, another JSON type, empty, or unparseable
	// — is dropped outright: no member delivery, no workspace broadcast.
	publishPayload := func(querier fakeAudienceQuerier, payload any) *fakeBroadcaster {
		bus := events.New()
		fb := &fakeBroadcaster{}
		registerListeners(bus, fb, newPrivateProjectAudience(querier))
		bus.Publish(events.Event{Type: filed, WorkspaceID: ppWorkspace, Payload: payload})
		return fb
	}
	for scenario, querier := range map[string]fakeAudienceQuerier{
		"workspace with private projects":    {},
		"workspace without private projects": {noPrivateProjects: true},
	} {
		for name, payload := range map[string]any{
			"missing":      map[string]any{"folder_id": "f"},
			"null":         map[string]any{"project_id": nil, "folder_id": "f"},
			"non-string":   map[string]any{"project_id": 42, "folder_id": "f"},
			"empty string": map[string]any{"project_id": "", "folder_id": "f"},
			"unparseable":  map[string]any{"project_id": "not-a-uuid", "folder_id": "f"},
		} {
			fb := publishPayload(querier, payload)
			if got := privateAudienceScopes(fb); len(fb.workspaceCalls) != 0 || len(got) != 0 {
				t.Errorf("%s, %s project_id: workspace broadcasts=%d delivered=%v, want the event dropped", scenario, name, len(fb.workspaceCalls), got)
			}
		}
	}
	// A valid id on a workspace with no private projects keeps the workspace
	// fanout: the shortcut answers before the private map is consulted.
	if fb := publishPayload(fakeAudienceQuerier{noPrivateProjects: true}, map[string]any{"project_id": ppPrivate, "folder_id": "f"}); len(fb.workspaceCalls) != 1 {
		t.Errorf("valid id on a workspace without private projects: workspace broadcasts = %d, want 1", len(fb.workspaceCalls))
	}
}
