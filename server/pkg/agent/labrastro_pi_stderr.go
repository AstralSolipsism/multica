package agent

import (
	"bytes"
	"strings"
)

// stderrSummary returns a sanitized tail of the retained stderr for
// Result.Error when Pi exits without a structured turn error — the same
// purpose stderrTail serves for the other backends.
//
// Sanitizing runs over the whole retained buffer, while a credential still has
// the key that identifies it, and the byte limit is applied to the result:
// limiting first would hand the sanitizer the end of a long credential with
// its key cut away. Once Pi has written more than the buffer keeps, the
// buffer's first line is such a fragment already — its start, and with it its
// key, is gone — so it is dropped whole rather than guessed at.
func (w *piStderrWatcher) stderrSummary() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	tail := w.tail
	if w.truncated {
		if i := bytes.IndexByte(tail, '\n'); i >= 0 {
			tail = tail[i+1:]
		} else {
			tail = nil
		}
	}
	return tailText([]byte(sanitizeAgentDiagnostic(string(tail))), agentStderrTailBytes)
}

// tailText renders the last max bytes of a retained stderr buffer the way
// Tail reports one: valid UTF-8 and whitespace-trimmed.
func tailText(buf []byte, max int) string {
	if len(buf) > max {
		buf = buf[len(buf)-max:]
	}
	return strings.TrimSpace(strings.ToValidUTF8(string(buf), ""))
}
