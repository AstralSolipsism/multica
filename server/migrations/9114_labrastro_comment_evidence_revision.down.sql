SET LOCAL lock_timeout = '2s';
DROP TRIGGER IF EXISTS labrastro_comment_evidence_revision ON comment;
DROP FUNCTION IF EXISTS labrastro_comment_evidence_revision();
ALTER TABLE comment DROP COLUMN IF EXISTS review_unchanged_since;
