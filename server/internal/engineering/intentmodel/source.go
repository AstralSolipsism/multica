// Package intentmodel extracts frozen Wiki inputs and evaluates them without
// access to projects, repositories or implementation observations.
package intentmodel

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/yuin/goldmark/ast"
)

const schema = "intent.v1"

type Diagnostic struct {
	Line int    `json:"line"`
	Code string `json:"code"`
}

type Manifest struct {
	Policies      []string     `json:"policies"`
	Policy        *string      `json:"policy"`
	RequiredLanes []string     `json:"required_lanes"`
	SpecSHA       string       `json:"spec_sha256"`
	EventSHA      string       `json:"event_sha256"`
	Diagnostics   []Diagnostic `json:"diagnostics"`
}

type source struct {
	Manifest
	vdm, quint string
	lines      map[string]int
	scenario   json.RawMessage
	inputs     scenario
}

func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }

// Inspect is deliberately independent of tool installation and execution.
func Inspect(body string, firstLine int) Manifest {
	return extract(body, firstLine).Manifest
}

func canonical(raw json.RawMessage) string {
	var v map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if !json.Valid(raw) || dec.Decode(&v) != nil || v == nil {
		return ""
	}
	b, _ := json.Marshal(v)
	return string(b)
}

func extract(body string, firstLine int) source {
	s := source{lines: map[string]int{}, Manifest: Manifest{Policies: []string{}, RequiredLanes: []string{}, Diagnostics: []Diagnostic{}}}
	report := func(line int, code string) { s.Diagnostics = append(s.Diagnostics, Diagnostic{line, code}) }
	body = strings.ReplaceAll(strings.ReplaceAll(body, "\r\n", "\n"), "\r", "\n")
	data := []byte(body)
	blocks := map[string]string{}
	engineering.WalkWikiCode(body, func(lang string, b *ast.FencedCodeBlock, base int) {
		if lang != "vdmsl" && lang != "intent-events" && lang != "quint" {
			return
		}
		line := firstLine + bytes.Count(data[:base+b.Info.Segment.Start], []byte("\n"))
		if string(b.Info.Segment.Value(data[base:])) != lang {
			report(line, "invalid_"+lang+"_info")
			return
		}
		if _, ok := blocks[lang]; ok {
			report(line, "duplicate_"+lang)
			return
		}
		s.lines[lang] = line + 1
		code := strings.TrimRight(strings.TrimPrefix(string(b.Lines().Value(data[base:])), "\ufeff"), "\n")
		if strings.TrimSpace(code) == "" {
			report(line, "empty_"+lang)
		}
		blocks[lang] = code + "\n"
	})
	if len(blocks) == 0 {
		return s
	}
	s.vdm, s.quint = blocks["vdmsl"], blocks["quint"]
	if s.vdm == "" {
		report(firstLine, "missing_vdmsl")
	} else {
		s.SpecSHA = digest(s.vdm + s.quint)
	}
	raw := json.RawMessage(blocks["intent-events"])
	if len(raw) == 0 {
		report(firstLine, "missing_intent-events")
		return s
	}
	var e struct {
		Schema        string          `json:"schema"`
		Policies      []string        `json:"policies"`
		Policy        *string         `json:"policy"`
		RequiredLanes []string        `json:"required_lanes"`
		Scenario      json.RawMessage `json:"scenario"`
	}
	if json.Unmarshal(raw, &e) != nil || e.Schema != schema || len(e.Policies) == 0 || e.Policy != nil && !slices.Contains(e.Policies, *e.Policy) || e.RequiredLanes == nil ||
		json.Unmarshal(e.Scenario, &s.inputs) != nil || !s.inputs.valid(e.Policies) || (s.quint != "") != (s.inputs.Quint != nil) {
		report(s.lines["intent-events"], "invalid_intent_events")
		return s
	}
	for _, lane := range e.RequiredLanes {
		if lane != "design" && lane != "implementation" {
			report(s.lines["intent-events"], "invalid_lane")
			return s
		}
	}
	s.Policies, s.Policy, s.RequiredLanes = e.Policies, e.Policy, e.RequiredLanes
	s.scenario = e.Scenario
	s.EventSHA = digest(canonical(raw))
	return s
}
