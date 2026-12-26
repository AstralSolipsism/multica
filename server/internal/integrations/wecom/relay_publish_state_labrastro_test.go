package wecom

// relay_publish_state_test.go — what one trip through the relay reports.
//
// A bool could not tell "the bus took it" from "a replica took the delivery"
// from "the publish call failed", and an inbox push needs all three. These pin
// the states that decision rests on, without a database: the bus and the claim
// store are the same doubles the reply-path tests use.

import (
	"context"
	"log/slog"
	"testing"
	"testing/synctest"
	"time"

	"github.com/multica-ai/multica/server/internal/util"
)

// stallFirstPollDedupe holds the FIRST ClaimState read until `until`, so the
// poll's next wait starts a known distance from the deadline instead of
// wherever eight sleeps happened to land. The poll runs on its caller's
// goroutine, so `until` needs no lock.
type stallFirstPollDedupe struct {
	*sharedDedupe
	until time.Time
}

func (d *stallFirstPollDedupe) ClaimState(ctx context.Context, key string) (claimState, error) {
	if d.sharedDedupe.claimStateCount() == 0 {
		time.Sleep(time.Until(d.until))
	}
	return d.sharedDedupe.ClaimState(ctx, key)
}

// TestRelayPublish_AcceptancePollEndsOnDeadline: a poll whose wait began near
// the deadline must be CLAMPED to what remains of the window -- the timer
// wait, no more and no less. Left at a full step, it ends up to a step
// (window/8) past the deadline: the publishing request is held that much
// longer before its caller may take the fallback route, and the wait now
// ends within a step of pollCtx's backstop (deadline + window/8 + 1ms),
// which turns the verdict into relayUncertain whenever it wins the select.
// Ended early instead, it fences the claim while a holder still has time to
// take the delivery.
//
// Virtual time makes the window exact. The stall wakes half a step short of
// the deadline; the clamped wait then ends ON it, while a full step returns
// half a step late and no wait at all returns half a step early.
func TestRelayPublish_AcceptancePollEndsOnDeadline(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		const window = 400 * time.Millisecond
		step := window / 8
		dedupe := &stallFirstPollDedupe{sharedDedupe: newSharedDedupe()}
		router := inboxPublishRouter(t, &fanoutRelay{}, dedupe,
			RelayConfig{AcceptanceWindow: window},
			&Outbound{senders: newSendersRegistry(), logger: slog.Default()})
		instID := util.UUIDToString(mustTestUUID(t))
		eventID := relayInboxEventID("item-deadline", "recipient-deadline", instID)

		start := time.Now()
		dedupe.until = start.Add(window - step/2)
		got := router.publishAwaitingHolder(context.Background(), relayFrame{
			Kind: relayKindInbox, InstallationID: instID,
			ChatID: "T_USER", ChatType: chatTypeSingleInt, Content: "card",
		}, eventID)
		elapsed := time.Since(start)

		if got != relayNoHolder {
			t.Fatalf("publish = %v over %d polls, want relayNoHolder", got, dedupe.claimStateCount())
		}
		if elapsed != window {
			t.Fatalf("publish returned after %v over %d polls, want exactly the %v window: the poll must wait out what the window has left, and no longer", elapsed, dedupe.claimStateCount(), window)
		}
		if v := dedupe.valueOf(dedupeKey(eventID)); v == "" || v == claimSettledValue || v == claimLostValue {
			t.Fatalf("claim value = %q, want a fencing token: a late holder must find the delivery taken", v)
		}
	})
}
