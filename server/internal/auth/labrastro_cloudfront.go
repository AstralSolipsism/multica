package auth

import (
	"os"
	"strings"
)

// cloudFrontCookieDomainOptional reports whether this deployment runs the
// CloudFront signer for signed URLs only — the state-file-driven attachment
// edge (OL-1782) signs one URL per request and never relies on signed cookies.
// Such a deployment must leave COOKIE_DOMAIN empty: the edge host is a separate
// machine, and a parent domain here would also scope the session cookies to
// it, so browsers would send them to the edge. The signer then starts without
// a cookie domain and SignedCookies issues none.
func cloudFrontCookieDomainOptional() bool {
	return strings.TrimSpace(os.Getenv("ATTACHMENT_EDGE_STATE_FILE")) != ""
}
