package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/internal/daemon/ysk"
	"github.com/multica-ai/multica/server/pkg/agent"
)

// Labrastro "You should know" (OL-187): the daemon loads the labrastro-ysk mod
// into a Claude or OMP task when the claim asks for it, and forwards the tips the mod
// produces. Neither step may affect the task itself.

const youShouldKnowReportTimeout = time.Minute

var (
	youShouldKnowReportRetry = []time.Duration{time.Second, 3 * time.Second}
	// youShouldKnowFlushTimeout bounds how long the end of a run waits for
	// its tips to reach the server.
	youShouldKnowFlushTimeout = 10 * time.Second
)

// prepareYouShouldKnow installs the mod when the claim carries
// `you_should_know` and the provider can run it, adding the variables
// that load it to agentEnv. It reports whether the mod is in; when it is not,
// nothing was written and agentEnv is unchanged.
func prepareYouShouldKnow(ctx context.Context, task Task, provider, cliVersion string, env *execenv.Environment, agentEnv map[string]string, logger *slog.Logger) bool {
	if (provider != "claude" && provider != "omp") || len(task.YouShouldKnow) == 0 || env == nil || env.MulticaConfigRoot == "" {
		return false
	}
	if provider == "claude" && !agent.SupportsClaudeYouShouldKnow(cliVersion) {
		logger.Info("you-should-know: Claude Code is too old for the tips mod; running without it",
			"claude_version", cliVersion, "minimum", agent.ClaudeYouShouldKnowMinVersion)
		return false
	}
	existing, ok := agentEnv[ysk.PluginDirsEnv]
	if !ok {
		existing = os.Getenv(ysk.PluginDirsEnv)
	}
	var vars map[string]string
	var err error
	if provider == "omp" {
		vars, err = ysk.InstallOMP(env.MulticaConfigRoot, task.YouShouldKnow)
	} else {
		vars, err = ysk.Install(env.MulticaConfigRoot, task.YouShouldKnow, existing)
	}
	if err != nil {
		logger.Warn("you-should-know: tips mod not installed; running without it", "error", err)
		return false
	}
	for key, value := range vars {
		agentEnv[key] = value
	}
	registerYouShouldKnowStop(ctx, env.MulticaConfigRoot, logger)
	return true
}

// youShouldKnowReporter returns the ExecOptions.OnYouShouldKnow callback for
// a task, and a flush for the end of the run. Each batch is posted on its own
// goroutine, so the stream reader never waits, and a failed post is only
// logged. The server keeps tips only while the task is active, so the run
// flushes before its end is reported; the wait is bounded and never fails
// the task.
func (d *Daemon) youShouldKnowReporter(taskID string, logger *slog.Logger) (report func(json.RawMessage), flush func()) {
	var posts sync.WaitGroup
	report = func(batch json.RawMessage) {
		posts.Add(1)
		go func() {
			defer posts.Done()
			ctx, cancel := context.WithTimeout(context.Background(), youShouldKnowReportTimeout)
			defer cancel()
			if err := d.client.ReportTaskTips(ctx, taskID, batch); err != nil {
				logger.Warn("you-should-know: tips report failed", "error", err)
			}
		}()
	}
	flush = func() {
		done := make(chan struct{})
		go func() {
			posts.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(youShouldKnowFlushTimeout):
			logger.Warn("you-should-know: tips still being reported as the run ends; the server may drop them")
		}
	}
	return report, flush
}

// ReportTaskTips posts one labrastro-ysk batch, as the mod wrote it, to the
// task's tips endpoint (OL-187 section 13 E).
func (c *Client) ReportTaskTips(ctx context.Context, taskID string, batch json.RawMessage) error {
	path := fmt.Sprintf("/api/daemon/tasks/%s/tips", url.PathEscape(taskID))
	return c.postJSONWithRetry(ctx, path, batch, nil, youShouldKnowReportRetry)
}

type youShouldKnowStopKey struct{}

// Shared only by one run's poller and mod installer. Polling starts before the
// environment is prepared, so remember a shutdown even before the file path is
// available. Re-enabling the workspace never restarts YSK in this run.
type youShouldKnowStop struct {
	mu       sync.Mutex
	path     string
	disabled bool
	written  bool
}

func withYouShouldKnowStop(ctx context.Context, task Task) context.Context {
	if len(task.YouShouldKnow) == 0 {
		return ctx
	}
	return context.WithValue(ctx, youShouldKnowStopKey{}, &youShouldKnowStop{})
}

func registerYouShouldKnowStop(ctx context.Context, configRoot string, logger *slog.Logger) {
	stop, _ := ctx.Value(youShouldKnowStopKey{}).(*youShouldKnowStop)
	if stop == nil {
		return
	}
	stop.mu.Lock()
	defer stop.mu.Unlock()
	stop.path = ysk.PathsFor(configRoot).Stop
	stop.write(logger)
}

// Detach before the environment lock is released: later tasks may reuse the
// same config root while the old handleTask is still reporting completion.
func unregisterYouShouldKnowStop(ctx context.Context) {
	stop, _ := ctx.Value(youShouldKnowStopKey{}).(*youShouldKnowStop)
	if stop == nil {
		return
	}
	stop.mu.Lock()
	defer stop.mu.Unlock()
	stop.path = ""
}

func updateYouShouldKnowStop(ctx context.Context, enabled *bool, logger *slog.Logger) {
	stop, _ := ctx.Value(youShouldKnowStopKey{}).(*youShouldKnowStop)
	if stop == nil {
		return
	}
	stop.mu.Lock()
	defer stop.mu.Unlock()
	if enabled != nil && !*enabled {
		stop.disabled = true
	}
	stop.write(logger)
}

// Caller holds mu. Only a successfully installed mod registers a path. Retry a
// failed write on the next poll, without interrupting the task; after success
// there is no more filesystem I/O, even if the workspace is enabled again.
func (s *youShouldKnowStop) write(logger *slog.Logger) {
	if !s.disabled || s.path == "" || s.written {
		return
	}
	if err := os.WriteFile(s.path, nil, 0o600); err != nil {
		logger.Warn("you-should-know: stop marker write failed; will retry", "error", err)
		return
	}
	s.written = true
}
