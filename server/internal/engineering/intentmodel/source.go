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

const (
	V1 = "intent.v1"
	V2 = "intent.v2"
)

func Supported(version string) bool { return version == V1 || version == V2 }

type Diagnostic struct {
	Line int    `json:"line"`
	Code string `json:"code"`
}

type Manifest struct {
	Schema        string       `json:"schema,omitempty"`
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
	schedule
	legacy activation
	spec   specification
	events json.RawMessage
}

func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }

// Parse returns the original event declaration for freezing alongside the
// same diagnostics and hashes served by the read-only manifest endpoint.
func Parse(body string, firstLine int) (Manifest, json.RawMessage) {
	s := extract(body, firstLine)
	return s.Manifest, s.events
}

func strict(raw []byte, dst any) bool {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	return json.Valid(raw) && d.Decode(dst) == nil
}

// Inspect is deliberately independent of tool installation and execution.
func Inspect(body string, firstLine int) Manifest {
	return extract(body, firstLine).Manifest
}

// HasEvents also detects malformed declarations for proposal authorization.
func HasEvents(body string) bool {
	found := false
	engineering.WalkWikiCode(body, func(lang string, _ *ast.FencedCodeBlock, _ int) { found = found || lang == "intent-events" })
	return found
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
	badEvents := false
	engineering.WalkWikiCode(body, func(lang string, b *ast.FencedCodeBlock, base int) {
		if lang != "vdmsl" && lang != "intent-events" && lang != "quint" {
			return
		}
		line := firstLine + bytes.Count(data[:base+b.Info.Segment.Start], []byte("\n"))
		if string(b.Info.Segment.Value(data[base:])) != lang {
			badEvents = badEvents || lang == "intent-events"
			report(line, "invalid_"+lang+"_info")
			return
		}
		if _, ok := blocks[lang]; ok {
			badEvents = badEvents || lang == "intent-events"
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
	s.events = raw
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
	if badEvents || !strict(raw, &e) || !Supported(e.Schema) || len(e.Policies) == 0 ||
		e.Policy != nil && !slices.Contains(e.Policies, *e.Policy) || !ValidLanes(e.RequiredLanes) || !s.load(e.Schema, e.Scenario, e.Policies) {
		report(s.lines["intent-events"], "invalid_intent_events")
		return s
	}
	s.Schema = e.Schema
	if (s.quint != "") != (s.Quint != nil) {
		report(s.lines["intent-events"], "inconsistent_quint")
	}
	s.Policies, s.Policy, s.RequiredLanes = e.Policies, e.Policy, e.RequiredLanes
	s.scenario = e.Scenario
	s.EventSHA = digest(canonical(raw))
	return s
}

func (s *source) load(version string, raw json.RawMessage, policies []string) bool {
	if version == V2 {
		if !strict(raw, &s.spec) || !s.spec.valid(policies) {
			return false
		}
		s.schedule = s.spec.schedule
	} else {
		if !strict(raw, &s.legacy) || !s.legacy.valid(policies) {
			return false
		}
		s.schedule = s.legacy.schedule
	}
	return true
}

func ValidLanes(lanes []string) bool {
	return len(lanes) == 1 && (lanes[0] == "design" || lanes[0] == "implementation") || len(lanes) == 2 && slices.Contains(lanes, "design") && slices.Contains(lanes, "implementation")
}
