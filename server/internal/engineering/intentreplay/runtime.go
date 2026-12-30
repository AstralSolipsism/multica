package intentreplay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// Only the operator can select the verifier. Its private socket is mounted
// into the API, never into an agent checkout or the product sandbox.
const SocketEnv = "MULTICA_INTENT_SOCKET"

type Runtime struct {
	ID          string `json:"runtime_id"`
	Environment string `json:"environment_sha256"`
	Tools       string `json:"toolchain_sha256"`
	Quint       string `json:"quint_toolchain_sha256"`
}

type Attempt struct {
	Runtime
	Token string `json:"attempt_sha256"`
}

type collectionRequest struct {
	Workspace string
	Project   string
	Patch     Patch
	Sequences []sequence
}

var unavailable = errors.New("verification_runtime_unavailable")

func SocketPath() (string, error) {
	socket := os.Getenv(SocketEnv)
	if !filepath.IsAbs(socket) {
		return "", unavailable
	}
	dir, err := os.Stat(filepath.Dir(socket))
	if err != nil || !dir.IsDir() || dir.Mode().Perm()&0077 != 0 {
		return "", unavailable
	}
	return socket, nil
}

func exchange(ctx context.Context, path string, body []byte) ([]byte, error) {
	socket, err := SocketPath()
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(socket)
	if err != nil || info.Mode()&os.ModeSocket == 0 {
		return nil, unavailable
	}
	transport := http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://verifier/"+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	res, err := transport.RoundTrip(req)
	if err != nil {
		return nil, unavailable
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.Header.Get("Intent-Request") != Digest(body) {
		return nil, errors.New("invalid_verification_receipt")
	}
	raw, err := io.ReadAll(http.MaxBytesReader(nil, res.Body, 16<<20))
	if err != nil {
		return nil, errors.New("incomplete_verification_receipt")
	}
	return raw, nil
}

// Probe only reads installation metadata. No tool or repository is opened.
func Probe(ctx context.Context) (Runtime, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	var rt Runtime
	raw, err := exchange(ctx, "runtime", nil)
	if err != nil || !strict(raw, &rt) || rt.ID == "" || rt.Environment == "" || rt.Tools == "" || rt.Quint == "" {
		return Runtime{}, unavailable
	}
	return rt, nil
}

type invocation struct {
	Attempt
	Input json.RawMessage
}

func (a Attempt) invoke(ctx context.Context, path string, input json.RawMessage) (json.RawMessage, error) {
	raw, err := json.Marshal(invocation{a, input})
	if err != nil {
		return nil, err
	}
	return exchange(ctx, path, raw)
}

func (a Attempt) EvaluateIntent(ctx context.Context, input json.RawMessage) (json.RawMessage, error) {
	return a.invoke(ctx, "evaluate", input)
}

func (a Attempt) Collect(ctx context.Context, workspace, projectID string, p Patch, m Manifest) (Capture, error) {
	seq, err := project(m)
	if err != nil {
		return Capture{}, err
	}
	input, err := json.Marshal(collectionRequest{workspace, projectID, p, seq})
	if err != nil {
		return Capture{}, err
	}
	raw, err := a.invoke(ctx, "collect", input)
	if err != nil {
		return Capture{}, err
	}
	var result Capture
	if !strict(raw, &result) {
		return Capture{}, errors.New("invalid_collection_receipt")
	}
	if result.Failure != "" {
		return Capture{}, errors.New(result.Failure)
	}
	if result.Commit != p.Commit {
		return Capture{}, errors.New("invalid_collection_receipt")
	}
	if _, ok := result.Readings.Values(m.Scenario.Traces); !ok {
		return Capture{}, errors.New("incomplete_fixture_readings")
	}
	return result, nil
}
