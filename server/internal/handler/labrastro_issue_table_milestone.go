package handler

import (
	"encoding/json"
	"errors"
)

// A missing filter leaves the project untouched. Both zero and "none" select unbound issues.
type engineeringStageID int32

func (m *engineeringStageID) UnmarshalJSON(data []byte) error {
	if string(data) == `"none"` {
		*m = 0
		return nil
	}
	var number int32
	if err := json.Unmarshal(data, &number); err != nil || number < 0 {
		return errors.New("invalid milestone")
	}
	*m = engineeringStageID(number)
	return nil
}

func (m *engineeringStageID) appendPredicate(where []string, addArg func(any) string) []string {
	if m == nil {
		return where
	}
	const match = "EXISTS (SELECT 1 FROM project_engineering_issue_milestone m WHERE m.workspace_id = i.workspace_id AND m.project_id = i.project_id AND m.issue_id = i.id"
	if *m == 0 {
		return append(where, "NOT "+match+")")
	}
	return append(where, match+" AND m.milestone = "+addArg(int32(*m))+")")
}
