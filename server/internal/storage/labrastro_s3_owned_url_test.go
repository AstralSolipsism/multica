package storage

import "testing"

// A CDN domain moves ObjectURL to the CDN form, so ownership cannot be a
// round-trip through it any more: rows written before keep the endpoint's own
// two forms, and besides the current form only those two are its own.
func TestS3Storage_OwnsObjectURL(t *testing.T) {
	s := &S3Storage{bucket: "multica", cdnDomain: "media.example.com", endpointURL: "http://minio:9000"}
	const key = "workspaces/ws/avatar.png"
	for _, tc := range []struct {
		rawURL string
		want   bool
	}{
		{"https://media.example.com/" + key, true},                   // what an upload writes today
		{"http://minio:9000/multica/" + key, true},                   // path-style endpoint row
		{"http://multica.minio:9000/" + key, true},                   // virtual-hosted endpoint row
		{"http://minio:9000/other-bucket/" + key, false},             // another bucket
		{"https://cdn.example.com/" + key, false},                    // another CDN
		{"https://lh3.googleusercontent.com/a.png", false},           // another site
		{"http://minio:9000/multica/workspaces/ws/other.png", false}, // another key
	} {
		if got := s.OwnsObjectURL(tc.rawURL, key); got != tc.want {
			t.Errorf("OwnsObjectURL(%q) = %v, want %v", tc.rawURL, got, tc.want)
		}
	}

	// Without a CDN domain the current form is the endpoint's own.
	s.cdnDomain = ""
	if !s.OwnsObjectURL("http://minio:9000/multica/"+key, key) || s.OwnsObjectURL("https://media.example.com/"+key, key) {
		t.Fatal("ownership must follow the configured CDN domain")
	}
}
