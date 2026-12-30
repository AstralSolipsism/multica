package handler

import (
	"errors"
	"net/http"
	"strings"
)

// maxImportArchiveUploadSize bounds the compressed upload accepted by the
// archive import path. The decompressed bundle is still held to the existing
// per-file / total / file-count caps (maxImportSkillMdSize, maxImportFileSize, maxImportTotalSize,
// maxImportFileCount); this outer cap just stops a client from streaming an
// unbounded compressed body before those decompression limits can apply. It is
// a variable so tests can lower it rather than send 16 MiB bodies.
var maxImportArchiveUploadSize int64 = 16 << 20 // 16 MiB

func parseSkillUpload(w http.ResponseWriter, r *http.Request) bool {
	// The cap covers the whole multipart body, so it leaves room for the form's
	// own framing; the archive itself is held to maxImportArchiveUploadSize once
	// read.
	r.Body = http.MaxBytesReader(w, r.Body, maxImportArchiveUploadSize+multipartOverheadBytes)
	if err := r.ParseMultipartForm(maxImportArchiveUploadSize); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "skill archive exceeds 16 MiB limit")
			return false
		}
		writeError(w, http.StatusBadRequest, "invalid multipart upload")
		return false
	}
	return true
}

func validateSkillArchiveRoot(skillMdEntries map[string]string, rootPrefix string) error {
	for candidate := range skillMdEntries {
		if !strings.HasPrefix(candidate, rootPrefix) {
			return errors.New("archive contains multiple skills; use multica skill package import <repository-url>")
		}
	}
	return nil
}
