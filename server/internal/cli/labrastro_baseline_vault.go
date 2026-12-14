package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"

	"github.com/multica-ai/multica/server/internal/engineering"
)

func (c *APIClient) DownloadBaselineVault(ctx context.Context, endpoint string, destination io.Writer) error {
	resp, err := c.baselineVaultRequest(ctx, http.MethodGet, endpoint, "", nil, 0)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return newHTTPError(http.MethodGet, endpoint, resp)
	}
	n, err := io.Copy(destination, io.LimitReader(resp.Body, engineering.MaxVaultZIPBytes+1))
	if n > engineering.MaxVaultZIPBytes {
		return fmt.Errorf("Vault ZIP exceeds 128 MiB")
	}
	return err
}

func (c *APIClient) ImportBaselineVault(ctx context.Context, endpoint string, archive io.Reader, size int64, fields map[string]string, out *engineering.VaultImportResult) error {
	var envelope bytes.Buffer
	writer := multipart.NewWriter(&envelope)
	for key, value := range fields {
		if err := writer.WriteField(key, value); err != nil {
			return err
		}
	}
	if _, err := writer.CreateFormFile("file", "vault.zip"); err != nil {
		return err
	}
	start := envelope.Len()
	if err := writer.Close(); err != nil {
		return err
	}
	data := envelope.Bytes()
	body := io.MultiReader(bytes.NewReader(data[:start]), archive, bytes.NewReader(data[start:]))
	resp, err := c.baselineVaultRequest(ctx, http.MethodPost, endpoint, writer.FormDataContentType(), body, size+int64(len(data)))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusUnprocessableEntity {
		return newHTTPError(http.MethodPost, endpoint, resp)
	}
	const maxResultBytes = 8 << 20
	data, err = io.ReadAll(io.LimitReader(resp.Body, maxResultBytes+1))
	if err != nil {
		return err
	}
	if len(data) > maxResultBytes {
		return fmt.Errorf("Vault import response too large")
	}
	err = json.Unmarshal(data, out)
	if resp.StatusCode == http.StatusOK || (err == nil && !out.OK && len(out.Errors) > 0) {
		return err
	}
	resp.Body = io.NopCloser(bytes.NewReader(data))
	return newHTTPError(http.MethodPost, endpoint, resp)
}

func (c *APIClient) baselineVaultRequest(ctx context.Context, method, endpoint, contentType string, body io.Reader, length int64) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+endpoint, body)
	if err != nil {
		return nil, err
	}
	c.setHeaders(req)
	if body != nil {
		req.Header.Set("Content-Type", contentType)
		req.ContentLength = length
	}
	client := *c.HTTPClient
	client.Timeout = 0
	resp, err := client.Do(req)
	return resp, wrapTransport(req, err)
}
