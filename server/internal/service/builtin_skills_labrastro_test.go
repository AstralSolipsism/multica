package service

import "testing"

func TestLabrastroPlatformReferenceContracts(t *testing.T) {
	skill, ok := findSkill(t, PlatformSkillName)
	if !ok {
		return
	}
	files := map[string]string{}
	for _, f := range skill.Files {
		files[f.Path] = f.Content
	}
	cases := []struct {
		file          string
		want, notWant []string
	}{
		{
			file: "references/pull-requests.md",
			want: []string{"settings.pr_merge_status", "joined-wakeups-v1", "issues.md#pr-linking"},
		},
		{
			file: "references/skill-organization.md",
			want: []string{
				"multica skill package import <url> --dry-run --output json",
				"multica skill package list --output json",
				"multica skill package list --full-id",
				"multica skill package rescan owner/repo --url https://github.com/owner/repo/tree/v2",
				"multica skill package dissolve <package> --dry-run",
				"multica skill package delete <package> --dry-run",
				"multica skill package delete <package> --yes",
				"multica skill folder tree --output json",
				"multica skill folder list --full-id",
				"multica skill folder get Engineering/Review",
				"multica skill folder create --name Review --parent Engineering",
				"multica skill folder update Engineering/Reviews --parent Other",
				"multica skill folder delete Reviews",
				"multica skill folder detach-skill <skill>",
				"multica skill folder move-skill <skill> <another-skill> --folder Engineering",
				"multica skill folder move-skill <skill> --root",
				"multica skill folder export --output-file skills-organization.json",
				"multica skill folder migrate --from-file skills-organization.json --dry-run",
				"--apply --preview-id <reviewed-token>",
				"task tokens cannot cross workspaces",
				"Any conflict blocks the entire apply",
				"multica skill package get <package-id> --output json",
				"multica skill package rescan <package-id> --apply --output json",
				"/api/skill-packages/preview",
				"/api/skill-packages/apply",
				"nonzero exit",
				"new or detached candidates require",
				"existing Labrastro release channel",
				"work limit remains 45 seconds",
				"at least 60 seconds",
				"MULTICA_HTTP_TIMEOUT",
			},
			notWant: []string{
				"the CLI has no detach command",
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.file, func(t *testing.T) {
			content, ok := files[tc.file]
			if !ok {
				t.Fatalf("platform skill does not ship %q", tc.file)
			}
			unwrapped := collapseSpace(content)
			for _, want := range tc.want {
				if !containsUnwrapped(unwrapped, want) {
					t.Errorf("%s missing %q", tc.file, want)
				}
			}
			for _, forbidden := range tc.notWant {
				if containsUnwrapped(unwrapped, forbidden) {
					t.Errorf("%s carries banned content %q", tc.file, forbidden)
				}
			}
		})
	}
}
