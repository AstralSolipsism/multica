package followup

import (
	"fmt"
	"testing"
)

func TestWikiFactScope(t *testing.T) {
	scope := []string{"rules#BR-4", "API-*"}
	if !InFactScope(scope, "rules", "BR-4") || !InFactScope(scope, "other", "API-2") || InFactScope(scope, "other", "BR-4") || InFactScope(scope, "rules", "BR-40") {
		t.Fatal("fact permission extended beyond the configured sections")
	}
}

func TestWikiEventReplayAndOverflow(t *testing.T) {
	signal := WikiSignal{Key: "broken", Source: "page@v2"}
	events := []WikiSignal{signal, signal}
	for i := range 32 {
		key := fmt.Sprint(i)
		events = append(events, WikiSignal{Key: key, Source: key})
	}
	keys, first := ScreenWiki(nil, events)
	if len(keys) != 0 || len(first.Events) != 30 {
		t.Fatal("unacknowledged work", keys, first)
	}
	keys, rest := ScreenWiki(first.Events, events)
	if len(rest.Sources) != 3 || len(keys) != 30 {
		t.Fatal(rest, keys)
	}
	keys = append(keys, rest.Events...)
	if _, replay := ScreenWiki(keys, events); len(replay.Sources) != 0 {
		t.Fatal(replay)
	}
	keys, _ = ScreenWiki(keys, events[2:])
	if _, again := ScreenWiki(keys, events); len(again.Sources) != 1 || again.Sources[0] != signal.Source {
		t.Fatal(again)
	}
}
