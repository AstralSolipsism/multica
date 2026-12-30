package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// DefaultDownloadBase is the internal Labrastro release source. Every update
// channel — `multica update`, the daemon auto-update poller, and the
// server-triggered runtime update — resolves versions and archives from here.
// The upstream multica-ai/multica GitHub Releases are never consulted: this
// fork carries internal customizations, and an upstream pull would overwrite
// them with an uncustomized binary.
//
// Layout (same source scripts/install.sh reads):
//
//	<base>/latest.json                      → {"version": "v0.4.40-labrastro.2", ...}
//	<base>/cli/<tag>/checksums.txt          → "<sha256>  <archive>" per line
//	<base>/cli/<tag>/<archive>              → multica-cli-<ver>-<goos>-<goarch>.<ext>
const DefaultDownloadBase = DefaultCloudURL + "/downloads"

// downloadBase is the mutable view of DefaultDownloadBase: a package var so
// tests can point the whole update flow at an httptest server.
var downloadBase = DefaultDownloadBase

// latestManifestURL and releaseAssetsBase name the two lookup points on the
// release source: the version manifest and one release's asset directory.
func latestManifestURL() string {
	return downloadBase + "/latest.json"
}

func releaseAssetsBase(tag string) string {
	return downloadBase + "/cli/" + tag
}

// Keep canonical decimal strings so even large revisions compare exactly.
// Legacy numeric installations sort as revision zero.
func parseReleaseVersion(v string) ([4]string, bool) {
	base, rev, tagged := strings.Cut(strings.TrimPrefix(strings.TrimSpace(v), "v"), "-labrastro.")
	if !tagged {
		rev = "0"
	} else if rev == "0" {
		return [4]string{}, false
	}
	numbers := strings.Split(base, ".")
	if len(numbers) != 3 || base == "0.0.0" {
		return [4]string{}, false
	}
	parts := [4]string{numbers[0], numbers[1], numbers[2], rev}
	for _, part := range parts {
		if part == "" || (len(part) > 1 && part[0] == '0') {
			return [4]string{}, false
		}
		for _, digit := range part {
			if digit < '0' || digit > '9' {
				return [4]string{}, false
			}
		}
	}
	return parts, true
}

func isLabrastroRelease(v string) bool {
	parts, ok := parseReleaseVersion(v)
	return ok && parts[3] != "0"
}

// latestManifest is the subset of the release source's latest.json we need.
type latestManifest struct {
	Version string `json:"version"`
}

// FetchLatestVersion returns the latest release tag published on the internal
// release source (e.g. "v0.4.40-labrastro.2").
func FetchLatestVersion() (string, error) {
	client := &http.Client{Timeout: 10 * time.Second, Transport: DefaultTransport()}
	resp, err := client.Get(latestManifestURL())
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("release manifest returned %d", resp.StatusCode)
	}

	var manifest latestManifest
	if err := json.NewDecoder(resp.Body).Decode(&manifest); err != nil {
		return "", err
	}
	tag := strings.TrimSpace(manifest.Version)
	if tag != manifest.Version || !strings.HasPrefix(tag, "v") || !isLabrastroRelease(tag) {
		return "", fmt.Errorf("release manifest version must be vX.Y.Z-labrastro.N, got %q", tag)
	}
	return tag, nil
}

// resolveReleaseAsset picks the archive for goos/goarch out of a release's
// checksum manifest and returns its name and expected SHA-256. The manifest is
// authoritative: an archive absent from checksums.txt is never downloaded, so
// a half-published release fails closed instead of installing unverified
// bytes — the auto-update poller runs unattended and an unverified binary
// swap is a supply-chain risk.
func resolveReleaseAsset(manifest []byte, tag, goos, goarch string) (string, string, error) {
	for _, candidate := range releaseAssetCandidates(tag, goos, goarch) {
		if sum, err := parseChecksumManifest(manifest, candidate); err == nil {
			return candidate, sum, nil
		} else if !errors.Is(err, errChecksumNotFound) {
			return "", "", err
		}
	}
	candidates := strings.Join(releaseAssetCandidates(tag, goos, goarch), ", ")
	return "", "", fmt.Errorf("no checksummed release asset for %s/%s (tried: %s)", goos, goarch, candidates)
}

var errChecksumNotFound = errors.New("checksum not found")

// The checksums file doubles as the archive listing. Resolve it before
// downloading the archive so a partially published release fails closed.
func fetchReleaseAsset(tag string, timeout time.Duration) (string, string, error) {
	manifest, err := fetchURLBytes(releaseAssetsBase(tag)+"/"+ChecksumManifestName, timeout)
	if err != nil {
		return "", "", fmt.Errorf("download checksum manifest: %w", err)
	}
	return resolveReleaseAsset(manifest, tag, runtime.GOOS, runtime.GOARCH)
}

// A checksummed archive can still contain a stale or wrong-platform binary.
func verifyStagedVersion(tmpPath, tag string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, tmpPath, "--version")
	cmd.WaitDelay = 2 * time.Second
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("verify downloaded binary version: %w", err)
	}
	line, _, _ := strings.Cut(string(out), "\n")
	fields := strings.Fields(line)
	if len(fields) < 2 || fields[0] != "multica" || normalizeReleaseTag(fields[1]) != tag {
		return fmt.Errorf("downloaded binary does not report %s: %q", tag, line)
	}
	return nil
}
