package storage

// OwnsObjectURL reports whether rawURL is an object URL this storage itself
// mints for key. ObjectURL only tells the form an upload writes today: once a
// CDN domain is configured it answers with that form, while every row written
// before keeps the object store's own. A reader must still recognise those as
// its own. Anything else — a picture hosted elsewhere, an object under
// another bucket, endpoint or CDN — is not.
func (s *S3Storage) OwnsObjectURL(rawURL, key string) bool {
	if s.uploadedURL(key) == rawURL {
		return true
	}
	if s.endpointURL == "" {
		return false
	}
	return customEndpointObjectURL(s.endpointURL, s.bucket, key, true) == rawURL ||
		customEndpointObjectURL(s.endpointURL, s.bucket, key, false) == rawURL
}
