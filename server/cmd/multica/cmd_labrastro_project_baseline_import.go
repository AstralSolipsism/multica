package main

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/spf13/cobra"
)

func baselineImportVault(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base string) error {
	var file *os.File
	var size int64
	var err error
	if name := mustString(cmd, "zip"); name != "" {
		file, size, err = openProjectInputFile(name, "--zip")
	} else {
		file, size, err = baselinePackVault(mustString(cmd, "dir"))
		if file != nil {
			defer os.Remove(file.Name())
		}
	}
	if err != nil {
		return baselineFailure(2, "cannot read Vault: %v", err)
	}
	defer file.Close()
	if size > engineering.MaxVaultZIPBytes {
		return baselineFailure(2, "Vault ZIP exceeds 128 MiB")
	}
	fields := map[string]string{"change_summary": mustString(cmd, "summary")}
	source, err := baselineSourceIssueParam(ctx, cmd, client)
	if err != nil {
		return err
	}
	if source != nil {
		fields["source_issue_id"] = *source
	}
	dryRun, _ := cmd.Flags().GetBool("dry-run")
	endpoint := fmt.Sprintf("%s/import?dry_run=%t", base, dryRun)
	var raw json.RawMessage
	if err := client.ImportBaselineVault(ctx, endpoint, file, size, fields, &raw); err != nil {
		var httpErr *cli.HTTPError
		if errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusUnprocessableEntity {
			message := cli.FormatError(httpErr, false)
			if code := cli.ServerErrorCode(httpErr); code != "" {
				message = fmt.Sprintf("%s (%s)", message, code)
			}
			return baselineFailure(2, "%s", message)
		}
		return baselineRequestError(err, true)
	}
	var result struct {
		OK      bool `json:"ok"`
		Summary struct {
			Create    int `json:"create_count"`
			Update    int `json:"update_count"`
			Restore   int `json:"restore_count"`
			Unchanged int `json:"unchanged_count"`
			Upload    int `json:"attachment_upload_count"`
			Reuse     int `json:"attachment_reuse_count"`
		} `json:"summary"`
		Changes []struct {
			Action string `json:"action"`
			Path   string `json:"vault_path"`
		} `json:"changes"`
		Errors   []engineering.VaultProblem `json:"errors"`
		Warnings []engineering.VaultProblem `json:"warnings"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return baselineFailure(1, "invalid Vault import response")
	}
	if mustString(cmd, "output") == "json" {
		fmt.Fprintln(cmd.OutOrStdout(), string(raw))
	} else {
		summary := result.Summary
		fmt.Fprintf(cmd.OutOrStdout(), "Create %d, update %d, restore %d, unchanged %d, new attachments %d, reused %d\n",
			summary.Create, summary.Update, summary.Restore, summary.Unchanged, summary.Upload, summary.Reuse)
		for _, change := range result.Changes {
			if change.Action != "unchanged" {
				fmt.Fprintf(cmd.OutOrStdout(), "%s\t%s\n", change.Action, change.Path)
			}
		}
		for _, problem := range append(result.Errors, result.Warnings...) {
			fmt.Fprintln(cmd.OutOrStdout(), problem.Error())
		}
	}
	if !result.OK {
		return baselineFailure(2, "Vault import validation failed")
	}
	return nil
}

func baselinePackVault(dir string) (*os.File, int64, error) {
	if !filepath.IsLocal(dir) {
		return nil, 0, fmt.Errorf("--dir must be inside the current directory")
	}
	cwd, err := os.OpenRoot(".")
	if err != nil {
		return nil, 0, err
	}
	defer cwd.Close()
	root, err := cwd.OpenRoot(dir)
	if err != nil {
		return nil, 0, err
	}
	defer root.Close()
	file, err := os.CreateTemp("", "baseline-vault-*.zip")
	if err != nil {
		return nil, 0, err
	}
	z := zip.NewWriter(file)
	remaining := int64(engineering.MaxVaultExpandedBytes)
	entries := 0
	err = fs.WalkDir(root.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil || name == "." {
			return err
		}
		if engineering.IgnoreVaultPath(name) {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if err := engineering.ValidateVaultPath(name); err != nil {
			return err
		}
		if !entry.Type().IsRegular() && !entry.IsDir() {
			return fmt.Errorf("refusing non-regular Vault entry %q", name)
		}
		if entry.IsDir() {
			return nil
		}
		entries++
		if entries > engineering.MaxVaultEntries {
			return fmt.Errorf("Vault contains more than 4000 files")
		}
		limit := min(remaining, int64(engineering.MaxVaultAttachmentBytes))
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Size() > limit {
			return fmt.Errorf("Vault file %q exceeds the archive size budget", name)
		}
		source, err := root.Open(name)
		if err != nil {
			return err
		}
		defer source.Close()
		dest, err := z.Create(name)
		if err != nil {
			return err
		}
		n, err := io.Copy(dest, io.LimitReader(source, limit+1))
		if n > limit {
			return fmt.Errorf("Vault file %q exceeds the archive size budget", name)
		}
		remaining -= n
		return err
	})
	if err == nil {
		err = z.Close()
	}
	var size int64
	if err == nil {
		size, err = file.Seek(0, io.SeekCurrent)
	}
	if err == nil {
		_, err = file.Seek(0, io.SeekStart)
	}
	if err != nil {
		file.Close()
		os.Remove(file.Name())
		return nil, 0, err
	}
	return file, size, nil
}
