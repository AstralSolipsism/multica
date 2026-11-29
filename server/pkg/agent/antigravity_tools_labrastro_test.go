package agent

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestAntigravityToolMessagesLabrastro(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name  string
		steps []string
		want  []Message
	}{
		{
			name: "active to error closes once",
			steps: []string{
				`{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}`,
				`{"step_index":2,"state":"ERROR","step_type":"tool","tool_info":{"output":"partial","error":{"type":"exit","message":"exit 1"}}}`,
				`{"step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command","tool_info":{"error":{"message":"repeated"}}}`,
				`{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command"}`,
			},
			want: []Message{
				{Type: MessageToolUse, CallID: "agy-step-2", Tool: "run_command"},
				{Type: MessageToolResult, CallID: "agy-step-2", Tool: "run_command", Output: "Tool error: exit: exit 1\npartial"},
			},
		},
		{
			name: "single error snapshot closes once",
			steps: []string{
				`{"step_index":2,"state":"error","step_type":"tool","tool_info":{"name":"run_command","error":{"message":"exit 1"}}}`,
				`{"step_index":2,"state":"error","step_type":"tool","tool_info":{"name":"run_command","error":{"message":"exit 1"}}}`,
			},
			want: []Message{
				{Type: MessageToolUse, CallID: "agy-step-2", Tool: "run_command"},
				{Type: MessageToolResult, CallID: "agy-step-2", Tool: "run_command", Output: "Tool error: exit 1"},
			},
		},
		{
			name: "error without details or output",
			steps: []string{
				`{"step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command"}`,
				`{"step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command"}`,
			},
			want: []Message{
				{Type: MessageToolUse, CallID: "agy-step-2", Tool: "run_command"},
				{Type: MessageToolResult, CallID: "agy-step-2", Tool: "run_command", Output: "Tool error: tool failed"},
			},
		},
		{
			name:  "error with output and no details",
			steps: []string{`{"step_index":2,"state":"ERROR","step_type":"tool","tool_name":"run_command","tool_info":{"output":{"reason":"failed"}}}`},
			want: []Message{
				{Type: MessageToolUse, CallID: "agy-step-2", Tool: "run_command"},
				{Type: MessageToolResult, CallID: "agy-step-2", Tool: "run_command", Output: `{"reason":"failed"}`},
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			states := make(map[int]antigravityToolState)
			var got []Message
			for _, raw := range tt.steps {
				var step antigravityStreamStepUpdate
				if err := json.Unmarshal([]byte(raw), &step); err != nil {
					t.Fatal(err)
				}
				got = append(got, antigravityToolMessages(&step, states)...)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("messages = %#v, want %#v", got, tt.want)
			}
		})
	}
}

func TestAntigravityToolInputNormalizationLabrastro(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name, tool  string
		input, want map[string]any
	}{
		{"shell command", "run_command", map[string]any{"CommandLine": "echo hello", "Cwd": "/workspace"}, map[string]any{"Cwd": "/workspace", "command": "echo hello"}},
		{"file read", "view_file", map[string]any{"AbsolutePath": "/workspace/a.go"}, map[string]any{"file_path": "/workspace/a.go"}},
		{
			name: "file write", tool: "write_to_file",
			input: map[string]any{"TargetFile": "/workspace/a.go", "CodeContent": "package main\n"},
			want:  map[string]any{"file_path": "/workspace/a.go", "content": "package main\n"},
		},
		{
			name: "file edit", tool: "replace_file_content",
			input: map[string]any{"TargetFile": "/workspace/a.go", "TargetContent": "before", "ReplacementContent": "after"},
			want:  map[string]any{"file_path": "/workspace/a.go", "old_string": "before", "new_string": "after"},
		},
		{
			name: "empty file", tool: "write_to_file",
			input: map[string]any{"TargetFile": "/workspace/empty.go", "CodeContent": ""},
			want:  map[string]any{"file_path": "/workspace/empty.go", "content": ""},
		},
		{
			name: "delete text", tool: "replace_file_content",
			input: map[string]any{"TargetFile": "/workspace/a.go", "TargetContent": "before", "ReplacementContent": ""},
			want:  map[string]any{"file_path": "/workspace/a.go", "old_string": "before", "new_string": ""},
		},
		{
			name: "insert text", tool: "replace_file_content",
			input: map[string]any{"TargetContent": "", "ReplacementContent": "after"},
			want:  map[string]any{"old_string": "", "new_string": "after"},
		},
		{
			name: "content collisions retained", tool: "custom",
			input: map[string]any{"CodeContent": "other", "content": "", "TargetContent": "before", "old_string": nil, "ReplacementContent": "after", "new_string": false},
			want:  map[string]any{"CodeContent": "other", "content": "", "TargetContent": "before", "old_string": nil, "ReplacementContent": "after", "new_string": false},
		},
		{
			name: "invalid content retained", tool: "custom",
			input: map[string]any{"CodeContent": 123, "TargetContent": nil, "ReplacementContent": false},
			want:  map[string]any{"CodeContent": 123, "TargetContent": nil, "ReplacementContent": false},
		},
		{
			name: "replacement chunks remain opaque", tool: "multi_replace_file_content",
			input: map[string]any{"TargetFile": "/workspace/a.go", "ReplacementChunks": []any{map[string]any{"TargetContent": "before", "ReplacementContent": ""}}},
			want:  map[string]any{"file_path": "/workspace/a.go", "ReplacementChunks": []any{map[string]any{"TargetContent": "before", "ReplacementContent": ""}}},
		},
		{"empty command retained", "run_command", map[string]any{"CommandLine": ""}, map[string]any{"CommandLine": ""}},
		{"empty path retained", "view_file", map[string]any{"AbsolutePath": ""}, map[string]any{"AbsolutePath": ""}},
		{"canonical fields win", "run_command", map[string]any{"CommandLine": "other", "command": "original", "AbsolutePath": "other", "file_path": "original"}, map[string]any{"CommandLine": "other", "command": "original", "AbsolutePath": "other", "file_path": "original"}},
		{"explicit canonical null retained", "run_command", map[string]any{"CommandLine": "other", "command": nil}, map[string]any{"CommandLine": "other", "command": nil}},
		{"invalid aliases ignored", "custom", map[string]any{"CommandLine": 123, "AbsolutePath": nil, "TargetFile": ""}, map[string]any{"CommandLine": 123, "AbsolutePath": nil, "TargetFile": ""}},
		{"unknown parameters retained", "custom", map[string]any{"custom": true}, map[string]any{"custom": true}},
		{"missing parameters", "run_command", nil, nil},
	}
	for _, tt := range tests {
		for _, state := range []string{"ERROR"} {
			t.Run(tt.name+"/"+state, func(t *testing.T) {
				before, err := json.Marshal(tt.input)
				if err != nil {
					t.Fatal(err)
				}
				index := 0
				step := antigravityStreamStepUpdate{
					StepIndex: &index, State: state, StepType: "tool", ToolName: tt.tool,
					ToolInfo: &antigravityStreamTool{Parameters: tt.input},
				}
				messages := antigravityToolMessages(&step, make(map[int]antigravityToolState))
				if len(messages) == 0 || messages[0].Type != MessageToolUse || !reflect.DeepEqual(messages[0].Input, tt.want) {
					t.Fatalf("messages = %+v, want tool use input %#v", messages, tt.want)
				}
				after, err := json.Marshal(tt.input)
				if err != nil {
					t.Fatal(err)
				}
				if string(before) != string(after) {
					t.Fatalf("provider parameters mutated: %s -> %s", before, after)
				}
				if got := antigravityToolInput(messages[0].Input); !reflect.DeepEqual(got, tt.want) {
					t.Fatalf("normalization is not idempotent: %#v", got)
				}
			})
		}
	}
}
