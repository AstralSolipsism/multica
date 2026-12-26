package handler

import (
	"net/url"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func (f baselineWikiFixture) readC4Components(query string) *testutil.Response {
	req := f.request("member", "GET", "/baseline/c4/components?"+query, nil, nil)
	return testutil.Call(f.t, testHandler.c4Components, req)
}

func (f baselineWikiFixture) component(query string) c4ComponentItem {
	f.t.Helper()
	var result struct{ Items []c4ComponentItem }
	f.readC4Components(query).Want(200).JSON(&result)
	if len(result.Items) != 1 {
		f.t.Fatalf("%s: %+v", query, result.Items)
	}
	return result.Items[0]
}

func TestC4ComponentOwnership(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	read, get := f.readC4Components, f.component
	const md = "```c4\nspecification { element system tag contract }\n" +
		`model {
			orders = system 'Orders' {
				#contract
				metadata { path 'api/orders' test 'orders_test.go::TestOrder' clauses ['rules#BR-1', 'more#BR-2'] }
			}
		}` + "\n```"
	f.create("session", "Map", "map", nil, nil, md)
	f.create("session", "More", "more", nil, nil, "## [BR-2] Two")
	second := issueBaselineTestEnv{f: f}
	dbfx.QueryRow(t, "SELECT id FROM project_baseline_clause WHERE project_id=$1 AND clause_key='BR-2'", f.project).Scan(&second.clause)
	source := newIssueBaselineTestEnv(t, true)
	addProjectMemberRow(t, source.f.project, f.memberUser)
	issue := dbfx.Issue(t, "Bound work", testutil.Cols{"project_id": source.f.project})
	issueBaselineTestRequest(source, "member", "POST", issue, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
	issueBaselineTestRequest(source, "member", "POST", issue, issueBaselineTestBody(second, "follows", "", "")).Want(200)
	linkMergedGitHubPRForTest(t, issue, "c4-orders")
	for _, key := range []string{"orders", "api/orders/web.go", "BR-1", env.clause, "rules#BR-1", second.clause, "orders_test.go::TestOrder"} {
		item := get("query=" + url.QueryEscape(key))
		if item.FQN != "orders" || item.Status != "active" || !item.Contract || len(item.Clauses) != 2 ||
			item.Clauses[0].ID.String() != env.clause || len(item.History) != 1 || item.History[0].RepoName != "c4-orders" {
			t.Fatalf("%s: %+v", key, item)
		}
	}
	testutil.Call(t, testHandler.UpdateIssue, source.f.request("session", "PUT", "/api/issues/"+issue,
		map[string]any{"status": "done", "project_id": nil}, map[string]string{"id": issue})).Want(200)
	if history := get("query=BR-1").History; len(history) != 1 {
		t.Fatalf("detached delivery has %d linked PRs", len(history))
	}
	removeProjectMemberRow(t, source.f.project, f.memberUser)
	if body := read("query=BR-1").Want(200).Text(); strings.Contains(body, "c4-orders") {
		t.Fatal(body)
	}
	read("revision=0").Want(400)
	read("query=../api").Want(400)
	read("query=orders_test.go::TestMissing").Want(200)
	read("revision=9").Want(404)
	f.fullWrite("session", "map", 1, "Text\n"+md)
	f.fullWrite("session", "map", 2, strings.Replace(md, "orders =", "sales =", 1))
	for _, q := range []string{"query=orders", "query=orders&revision=3&page=map", "query=BR-1&revision=1&page=map"} {
		ref := get(q)
		if ref.Status != "renamed" || ref.CurrentFQN != "sales" || ref.LastVerified != 2 {
			t.Fatal(ref)
		}
	}
	f.fullWrite("session", "map", 3, "No model")
	f.fullWrite("session", "map", 4, strings.Replace(md, "orders =", "other =", 1))
	for _, q := range []string{"query=orders&revision=1", "query=orders&revision=5&page=map"} {
		ref := get(q)
		if ref.Status != "deleted" || ref.LastVerified != 2 || ref.CurrentFQN != "" || len(ref.CurrentPaths) != 0 {
			t.Fatal(ref)
		}
	}
	if item := get("query=api/orders/web.go"); item.FQN != "other" {
		t.Fatal(item)
	}
}

func TestC4ComponentInvalidIntermediatePath(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	const md = "```c4\nspecification { element system }\nmodel { orders = system { metadata { path 'api' } } }\n```"
	f.create("session", "Map", "map", nil, nil, md)
	f.fullWrite("session", "map", 1, strings.Replace(md, "'api'", "'/api'", 1))
	f.fullWrite("session", "map", 2, strings.Replace(md, "model {", "model { other = system { metadata { path 'api' } }", 1))
	f.readC4Components("query=orders&revision=1").Want(422)
	f.fullWrite("session", "map", 3, strings.Replace(md, "orders =", "sales =", 1))
	for _, q := range []string{"query=orders&revision=2", "query=orders&revision=3"} {
		f.readC4Components(q).Want(422)
	}
	for _, q := range []string{"query=orders&revision=1", "query=orders", "kind=path&query=api/file.go&revision=1"} {
		item := f.component(q)
		if item.Status != "renamed" || item.CurrentFQN != "sales" || item.LastVerified != 1 {
			t.Fatalf("%s: %+v", q, item)
		}
	}
}

func TestC4ComponentQueryKinds(t *testing.T) {
	f := newBaselineWikiFixture(t)
	f.enable()
	const md = "```c4\nspecification { element system }\n" + `model {
		root = system { metadata { path '.' } }
		api = system { metadata { path 'server/api' } }
		files = system { metadata { path 'api' clause 'api' } }
		store = system { metadata { path 'orders' } }
		orders = system
		legacy = system { metadata { path 'checkout' } }
	}` + "\n```"
	f.create("session", "Map", "map", nil, nil, md)
	f.fullWrite("session", "map", 1, strings.NewReplacer("orders = system", "", "legacy =", "billing =").Replace(md))
	for query, want := range map[string]string{
		"kind=path&query=api": "files", "kind=component&query=api": "api", "kind=clause&query=api": "files",
		"kind=path&query=orders": "store", "kind=path&query=README": "root", "query=.": "root", "query=lib/main.go": "root",
	} {
		if item := f.component(query); item.FQN != want {
			t.Errorf("%s: got %s, want %s", query, item.FQN, want)
		}
	}
	for query, want := range map[string]string{"query=orders": "deleted", "kind=component&query=orders": "deleted", "query=legacy": "renamed"} {
		if item := f.component(query); item.Status != want {
			t.Errorf("%s: %+v", query, item)
		}
	}
	for _, query := range []string{"query=BR-999", "query=rules%23API:+Orders", "query=file.test.ts:12", "query=rules%23missing", "kind=clause&query=orders"} {
		var result struct{ Items []c4ComponentItem }
		f.readC4Components(query).Want(200).JSON(&result)
		if len(result.Items) != 0 {
			t.Errorf("%s: %+v", query, result.Items)
		}
	}
	for _, query := range []string{"kind=unknown&query=api", "query=C:/api", "query=../api:12", "kind=path&query=/api"} {
		f.readC4Components(query).Want(400)
	}
}
