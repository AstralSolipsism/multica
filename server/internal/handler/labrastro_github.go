package handler

import (
	"fmt"
	"net/http"
	"time"

	"github.com/multica-ai/multica/server/internal/integrations/ghsnapshot"
	"github.com/multica-ai/multica/server/internal/qoderruntime"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func staleGitHubSnapshot(state string, age time.Duration) bool {
	return (state == "open" || state == "draft") && age > ghsnapshot.StaleThreshold
}

func prComparisonChanged(prev db.GithubPullRequest, head, base string) bool {
	return prev.HeadSha != head || prev.BaseSha != base
}

func transientGitHubTokenError(status int) error {
	if status >= 500 || status == http.StatusRequestTimeout || status == http.StatusTooManyRequests {
		return fmt.Errorf("%w: github status %d", qoderruntime.ErrGitHubAppTransient, status)
	}
	return nil
}
