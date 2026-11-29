package service

import (
	"strings"
)

func quickActionsSeparators(output string) (string, func(string) string) {
	newline := "\n"
	if !strings.ContainsAny(output, "\r\n") {
		// Match wholly escaped output before the body decoder protects fences.
		// Do not decode the body or JSON strings just to find footer boundaries.
		newline = `\n`
		if strings.Contains(output, "```quick-actions"+`\r\n`) {
			newline = `\r\n`
		}
	}
	trimEnd := func(s string) string {
		for {
			s = strings.TrimRight(s, " \t\n")
			if !strings.HasSuffix(s, newline) {
				return s
			}
			if newline[0] == '\\' {
				slashes := 0
				for i := len(s) - len(newline) - 1; i >= 0 && s[i] == '\\'; i-- {
					slashes++
				}
				if slashes%2 != 0 {
					return s // A doubled backslash ends in literal text, not a separator.
				}
			}
			s = strings.TrimSuffix(s, newline)
		}
	}
	return newline, trimEnd
}
