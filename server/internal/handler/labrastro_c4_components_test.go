package handler

import (
	"net/url"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestC4ComponentOwnership(t *testing.T) {
	env := newIssueBaselineTestEnv(t, false)
	f := env.f
	read := func(query string) *testutil.Response {
		req := f.request("member", "GET", "/baseline/c4/components?"+query, nil, nil)
		return testutil.Call(t, testHandler.c4Components, req)
	}
	get := func(query string) c4ComponentItem {
		t.Helper()
		var result struct{ Items []c4ComponentItem }
		read(query).Want(200).JSON(&result)
		if len(result.Items) != 1 {
			t.Fatalf("%s: %+v", query, result.Items)
		}
		return result.Items[0]
	}
	const md = "```c4\nspecification { element system tag contract }\n" +
		`model {
			orders = system 'Orders' {
				#contract
				metadata { path 'api/orders' test 'orders_test.go::TestOrder' clause 'rules#BR-1' }
			}
		}` + "\n```"
	f.create("session", "Map", "map", nil, nil, md)
	source := newIssueBaselineTestEnv(t, true)
	addProjectMemberRow(t, source.f.project, f.memberUser)
	issue := dbfx.Issue(t, "Bound work", testutil.Cols{"project_id": source.f.project})
	issueBaselineTestRequest(source, "member", "POST", issue, issueBaselineTestBody(env, "follows", "", env.basis)).Want(200)
	linkMergedGitHubPRForTest(t, issue, "c4-orders")
	for _, key := range []string{"orders", "api/orders/web.go", "BR-1", env.clause, "rules#BR-1", "orders_test.go::TestOrder"} {
		item := get("query=" + url.QueryEscape(key))
		if item.FQN != "orders" || item.Status != "active" || !item.Contract || len(item.Clauses) != 1 ||
			item.Clauses[0].ID.String() != env.clause || len(item.History) != 1 || item.History[0].RepoName != "c4-orders" {
			t.Fatalf("%s: %+v", key, item)
		}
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
