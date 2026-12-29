package middleware

import (
	"net/http"
	"strings"

	"github.com/multica-ai/multica/server/internal/util"
)

// Match only concrete Wiki operations. The handlers recheck the binding,
// live authority and selected targets under their project locks.
func wikiRequestAllowed(r *http.Request, project string) bool {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return true
	}
	if r.Method != http.MethodPost {
		return false
	}
	path := r.URL.Path
	base := "/api/projects/" + project
	switch path {
	case base + "/wiki-agent/permissions", base + "/wiki-agent/intent-checks", base + "/wiki-agent/proposals", base + "/baseline/impact-preview", base + "/baseline/impact-apply":
		return true
	}
	resource := func(prefix, suffix string) bool {
		id, ok := strings.CutPrefix(path, prefix)
		if !ok {
			return false
		}
		id, ok = strings.CutSuffix(id, suffix)
		if !ok {
			return false
		}
		_, err := util.ParseUUID(id)
		return err == nil
	}
	return resource(base+"/wiki-agent/proposals/", "/decide") ||
		resource(base+"/baseline/clauses/", "/activate") ||
		resource("/api/issues/", "/baseline-bindings") || resource("/api/issues/", "/verdicts")
}
