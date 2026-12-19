package daemon

import (
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type HeartbeatExtras = protocol.HeartbeatExtras

func (d *Daemon) heartbeatBatchExtras(ids []string) map[string]HeartbeatExtras {
	extras := make(map[string]HeartbeatExtras, len(ids))
	for _, id := range ids {
		if e := d.heartbeatExtrasFor(id); e != (HeartbeatExtras{}) {
			extras[id] = e
		}
	}
	return extras
}
