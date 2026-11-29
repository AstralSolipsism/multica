// Package remotemcp implements the security boundary shared by Remote MCP
// Plugin discovery and the daemon's task-scoped broker.
package remotemcp

import (
	"context"
	"net/http"
	"net/url"
)

// ValidatePublicHTTPSEndpointAllowingProxyFakeIP is
// ValidatePublicHTTPSEndpoint for callers behind a transparent proxy in
// fake-ip mode (Mihomo/Clash enhanced-mode), whose resolver answers every
// public hostname with an address from the 198.18.0.0/15 pool: the pool
// passes the resolved-address check there, exactly as it does in
// NewSecureHTTPClientAllowingProxyFakeIP's dial gate. Every other reserved
// range stays refused.
func ValidatePublicHTTPSEndpointAllowingProxyFakeIP(ctx context.Context, raw string, allowedHosts []string, resolver Resolver) (*url.URL, error) {
	return validatePublicHTTPSEndpoint(ctx, raw, allowedHosts, resolver, true)
}

// NewSecureHTTPClientAllowingProxyFakeIP is NewSecureHTTPClient for callers
// behind a transparent proxy in fake-ip mode, whose resolver answers every
// public hostname with an address from the 198.18.0.0/15 pool: the dial-time
// re-resolve accepts the pool exactly when validation did, so the precheck
// and the connection agree on the range. Every other reserved range is
// still refused at dial.
func NewSecureHTTPClientAllowingProxyFakeIP(endpoint *url.URL) *http.Client {
	return newSecureHTTPClient(endpoint, true)
}
