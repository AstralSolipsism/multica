package channel

import (
	"net/url"
	"strings"
)

func parseLabrastroWikiReference(reference string) (projectID, pageSlug, section string, ok bool) {
	main, rawSection, hasSection := strings.Cut(reference, "#")
	rawProjectID, rawSlug, hasSlash := strings.Cut(main, "/")
	if !hasSlash || rawSlug == "" || strings.Contains(rawSlug, "/") {
		return "", "", "", false
	}
	id, valid := parseReferenceUUID(rawProjectID)
	if !valid {
		return "", "", "", false
	}
	pageSlug, err := url.PathUnescape(rawSlug)
	if err != nil || strings.TrimSpace(pageSlug) == "" || strings.Contains(pageSlug, "/") || strings.ContainsAny(pageSlug, " \t\r\n") {
		return "", "", "", false
	}
	if hasSection && rawSection != "" {
		section, err = url.PathUnescape(rawSection)
		if err != nil {
			return "", "", "", false
		}
	}
	return id, pageSlug, section, true
}

func resolveLabrastroWikiReference(appURL, reference string, loadWorkspace func() (WorkspaceLinkInfo, error)) string {
	projectID, pageSlug, section, ok := parseLabrastroWikiReference(reference)
	if !ok {
		return ""
	}
	ws, err := loadWorkspace()
	if err != nil || ws.Slug == "" {
		return ""
	}
	link := strings.TrimRight(appURL, "/") + "/" + url.PathEscape(ws.Slug) +
		"/projects/" + url.PathEscape(projectID) + "?tab=wiki&page=" + url.QueryEscape(pageSlug)
	if section != "" {
		link += "&section=" + url.QueryEscape(section)
	}
	return link
}
