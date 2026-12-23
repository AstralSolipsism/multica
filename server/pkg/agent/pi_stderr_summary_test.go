package agent

import (
	"fmt"
	"io"
	"strings"
	"testing"
	"unicode/utf8"
)

// piFakeCredentialChunk is synthetic: ten bytes with no meaning, repeated to
// whatever length a case needs.
const piFakeCredentialChunk = "Zq7Xk2Vb9N"

const piCrashReason = "FATAL ERROR: Reached heap limit"

// piAssertNoCredentialFragment fails when any five-byte window of value
// survives in got. Matching whole chunks alone would miss the pieces a byte
// limit leaves at either end of a cut.
func piAssertNoCredentialFragment(t *testing.T, got, value string) {
	t.Helper()
	for i := 0; i+5 <= len(value); i++ {
		if strings.Contains(got, value[i:i+5]) {
			t.Fatalf("credential fragment %q survived in %q", value[i:i+5], got)
		}
	}
}

// piCrashDiagnostics returns about size bytes of diagnostic lines, ending with
// the crash reason and no trailing newline.
func piCrashDiagnostics(size int) string {
	var b strings.Builder
	for i := 0; b.Len() < size-len(piCrashReason)-1; i++ {
		fmt.Fprintf(&b, "diagnostic line %04d\n", i)
	}
	b.WriteString(piCrashReason)
	return b.String()
}

// TestPiStderrSummarySanitizesBeforeLimiting covers the inputs where a byte
// limit and a credential meet: the summary must carry the crash reason and
// no piece of the credential, and never exceed agentStderrTailBytes.
func TestPiStderrSummarySanitizesBeforeLimiting(t *testing.T) {
	t.Parallel()

	longValue := strings.Repeat(piFakeCredentialChunk, 70)
	hugeValue := strings.Repeat(piFakeCredentialChunk, 700)
	tests := []struct {
		name        string
		stderr      string
		credential  string
		wantRefused bool
		// cutInsideRune marks an input whose summary limit lands inside a
		// multi-byte rune; the test checks the input really is built that way.
		cutInsideRune bool
	}{
		{
			// About 2.5 KB. Limiting to the last 2048 bytes first cut inside
			// the credential, and the sanitizer then saw no key to redact by.
			name:       "credential longer than the summary limit",
			stderr:     "Authorization: Bearer " + longValue + "\n" + piCrashDiagnostics(1781),
			credential: longValue,
		},
		{
			// More than piStderrTailLimit: the retained tail begins inside the
			// credential, with its key already dropped by the retention cut.
			name: "credential cut by the retention limit",
			stderr: strings.Repeat("noise line\n", 182) +
				"Authorization: Bearer " + hugeValue + "\n" +
				piResumeRefusedMarker + ": /gone\n" + piCrashDiagnostics(1500-len(piResumeRefusedMarker)-8),
			credential:  hugeValue,
			wantRefused: true,
		},
		{
			// The limit lands on the middle byte of a euro sign.
			name:          "limit lands inside a multi-byte rune",
			stderr:        "debug: started\n" + strings.Repeat("€", 701) + "\nheap out of memory\n" + piCrashReason,
			cutInsideRune: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			w := newPiStderrWatcher(io.Discard)
			if _, err := w.Write([]byte(tt.stderr)); err != nil {
				t.Fatalf("write: %v", err)
			}
			if tt.cutInsideRune {
				if cut := len(tt.stderr) - agentStderrTailBytes; cut <= 0 || utf8.RuneStart(tt.stderr[cut]) {
					t.Fatalf("test input does not put the limit inside a rune")
				}
			}

			summary := w.stderrSummary()
			if !strings.Contains(summary, piCrashReason) {
				t.Fatalf("summary %q lost the crash reason", summary)
			}
			if len(summary) > agentStderrTailBytes {
				t.Fatalf("summary is %d bytes, want at most %d", len(summary), agentStderrTailBytes)
			}
			if !utf8.ValidString(summary) {
				t.Fatalf("summary %q is not valid UTF-8", summary)
			}
			piAssertNoCredentialFragment(t, summary, tt.credential)

			if got := w.resumeRefused(); got != tt.wantRefused {
				t.Fatalf("resumeRefused() = %v after stderrSummary(), want %v", got, tt.wantRefused)
			}
		})
	}
}

// TestPiStderrSummaryDropsUnterminatedFragment covers the retention cut with
// no line end anywhere after it: the whole retained tail is then a fragment
// whose key is gone, so the summary is empty rather than 2048 bytes of it.
func TestPiStderrSummaryDropsUnterminatedFragment(t *testing.T) {
	t.Parallel()

	value := strings.Repeat(piFakeCredentialChunk, 1000)
	w := newPiStderrWatcher(io.Discard)
	if _, err := w.Write([]byte("Authorization: Bearer " + value)); err != nil {
		t.Fatalf("write: %v", err)
	}
	if got := w.stderrSummary(); got != "" {
		t.Fatalf("unterminated stderr fragment retained %d bytes, want none", len(got))
	}
}
