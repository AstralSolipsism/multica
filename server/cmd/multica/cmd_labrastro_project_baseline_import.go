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
	"strings"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/engineering"
	"github.com/spf13/cobra"
)

func baselineImportVault(ctx context.Context, cmd *cobra.Command, client *cli.APIClient, base string) error {
	var file *os.File
	var size int64
	var err error
	if name := mustString(cmd, "zip"); name != "" {
		file, size, err = openProjectInputFile(name, "zip")
	} else {
		file, size, err = baselinePackVault(mustString(cmd, "dir"))
		if file != nil {
			defer os.Remove(file.Name())
		}
	}
	if err != nil {
		return err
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
	var result engineering.VaultImportResult
	if err := client.ImportBaselineVault(ctx, endpoint, file, size, fields, &result); err != nil {
		var httpErr *cli.HTTPError
		if errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusUnprocessableEntity {
			message := cli.FormatError(httpErr, false)
			if code := cli.ServerErrorCode(httpErr); code != "" {
				message = fmt.Sprintf("%s (%s)", message, code)
			}
			return baselineFailure(2, "%s", message)
		}
		return baselineRequestError(err, !dryRun)
	}
	if mustString(cmd, "output") == "json" {
		if err := json.NewEncoder(cmd.OutOrStdout()).Encode(result); err != nil {
			return err
		}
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
	root, err := baselineOpenDir(dir)
	if err != nil {
		return nil, 0, err
	}
	defer root.Close()
	file, err := os.CreateTemp("", "baseline-vault-*.zip")
	if err != nil {
		return nil, 0, baselineFailure(2, "cannot create Vault: %v", err)
	}
	z := zip.NewWriter(file)
	var budget engineering.VaultBudget
	err = fs.WalkDir(root.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil || name == "." {
			return err
		}
		if strings.Contains(name, `\`) {
			return fmt.Errorf("invalid Vault path containing a backslash: %s", name)
		}
		if entry.Type().IsRegular() && !engineering.SupportedVaultFile(name) {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		keep, problem := budget.Add(name, info)
		if problem != nil {
			return problem
		}
		if !keep && entry.IsDir() {
			return fs.SkipDir
		}
		if !keep || entry.IsDir() {
			return nil
		}
		source, err := root.Open(name)
		if err != nil {
			return err
		}
		defer source.Close()
		return engineering.WriteVaultFile(z, name, source, info.Size())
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
		return nil, 0, baselineFailure(2, "cannot pack Vault: %v", err)
	}
	return file, size, nil
}
