package handler

import (
	"bytes"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

// lowerSizeCap sets *limit to size until the test ends, so a boundary test can
// send small bodies. At the real caps each case costs seconds and gigabytes
// under -race.
func lowerSizeCap(t *testing.T, limit *int64, size int64) {
	t.Helper()
	orig := *limit
	*limit = size
	t.Cleanup(func() { *limit = orig })
}

// newUploadFormRequest builds a multipart POST to target whose form carries
// data in the "file" field, followed by alternating name/value text fields.
func newUploadFormRequest(t *testing.T, target, filename string, data []byte, fields ...string) *http.Request {
	t.Helper()
	if len(fields)%2 != 0 {
		t.Fatal("newUploadFormRequest needs name/value field pairs")
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(data); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < len(fields); i += 2 {
		if err := writer.WriteField(fields[i], fields[i+1]); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, target, &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("X-User-ID", testUserID)
	return req
}

// malformedUploadFormRequest builds a multipart POST to target with no parts
// in its body, so parsing fails without reaching any size cap.
func malformedUploadFormRequest(target string) *http.Request {
	req := httptest.NewRequest(http.MethodPost, target, strings.NewReader("not a multipart body"))
	req.Header.Set("Content-Type", "multipart/form-data; boundary=absent")
	req.Header.Set("X-User-ID", testUserID)
	return req
}

// TestUploadFile_CapCountsTheFileNotTheForm pins maxUploadSize to the uploaded
// file and keeps the body cap as a separate guard. The web client accepts any
// file up to MAX_FILE_SIZE, so counting the multipart framing against the cap
// rejected files at or just under 100 MB (OL-143).
func TestUploadFile_CapCountsTheFileNotTheForm(t *testing.T) {
	const fileCap = 1 << 20
	lowerSizeCap(t, &maxUploadSize, fileCap)

	// upload runs req against a fresh mockStorage and returns the sizes of the
	// files that reached it.
	upload := func(t *testing.T, req *http.Request, status int) []int {
		t.Helper()
		store := &mockStorage{}
		origStorage := testHandler.Storage
		testHandler.Storage = store
		t.Cleanup(func() { testHandler.Storage = origStorage })

		testutil.Call(t, testHandler.UploadFile, req).Want(status)
		var stored []int
		for _, data := range store.files {
			stored = append(stored, len(data))
		}
		return stored
	}

	for _, tc := range []struct {
		name    string
		file    int // bytes in the file field
		padding int // bytes in an extra text field
		status  int
		stored  []int
	}{
		{"file exactly at the cap", fileCap, 0, http.StatusOK, []int{fileCap}},
		{"file one byte over the cap", fileCap + 1, 0, http.StatusRequestEntityTooLarge, nil},
		// The file is legal, so only the body cap can reject this form.
		{"file at the cap in a form past the body cap", fileCap, multipartOverheadBytes, http.StatusRequestEntityTooLarge, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := newUploadFormRequest(t, "/api/upload-file", "sized.bin", make([]byte, tc.file),
				"padding", strings.Repeat("x", tc.padding))
			if past := req.ContentLength > fileCap+multipartOverheadBytes; past != (tc.padding > 0) {
				t.Fatalf("form of %d bytes: past the body cap = %v, want only when padded", req.ContentLength, past)
			}
			if stored := upload(t, req, tc.status); !slices.Equal(stored, tc.stored) {
				t.Fatalf("stored upload sizes = %v, want %v", stored, tc.stored)
			}
		})
	}

	t.Run("malformed form", func(t *testing.T) {
		if stored := upload(t, malformedUploadFormRequest("/api/upload-file"), http.StatusBadRequest); len(stored) != 0 {
			t.Fatalf("a malformed form reached storage: %v", stored)
		}
	})
}

// ---------------------------------------------------------------------------
// GetAttachmentContent tests (preview proxy)
// ---------------------------------------------------------------------------

func TestUploadMediaLimitUsesFileBytes(t *testing.T) {
	lowerSizeCap(t, &maxUploadSize, 7)
	h := *testHandler
	h.Storage = &mockStorage{}
	for _, tc := range []struct {
		name, data string
		status     int
	}{
		{"archive.mp4", "PK\x03\x04data", 413},
		{"archive.svg", "PK\x03\x04data", 413},
		{"picture.bin", "\x89PNG\r\n\x1a\n", 200},
		// a real WebM (EBML) header sniffs as video: over the cap, still accepted
		{"clip.webm", "\x1a\x45\xdf\xa3\x42\x82\x84webm", 200},
		{"small.bin", "1234567", 200},
	} {
		req := newUploadFormRequest(t, "/api/upload-file?media=1", tc.name, []byte(tc.data))
		testutil.Call(t, h.UploadFile, req).Want(tc.status)
	}
}

// TestUploadMediaLimitLetsVideoPastUploadLimit closes the `video/` branch of
// isImageOrVideo at the real caps: a file over the 100 MiB upload limit whose
// leading bytes are a genuine MP4 header is media and is accepted. One real
// cap costs seconds under -race, so the WebM header runs over a lowered cap
// above.
func TestUploadMediaLimitLetsVideoPastUploadLimit(t *testing.T) {
	h := *testHandler
	h.Storage = &mockStorage{}
	data := make([]byte, maxUploadSize+1)
	copy(data, "\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom")
	req := newUploadFormRequest(t, "/api/upload-file?media=1", "clip.mp4", data)
	testutil.Call(t, h.UploadFile, req).Want(http.StatusOK)
}
