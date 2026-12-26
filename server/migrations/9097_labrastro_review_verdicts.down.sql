DROP TABLE IF EXISTS issue_review_verdict;
ALTER TABLE vcs_pull_request DROP COLUMN base_sha;
ALTER TABLE github_pull_request DROP COLUMN base_sha;
