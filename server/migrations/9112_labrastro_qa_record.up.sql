-- NULL preserves the live source check for verdicts without signing evidence.
ALTER TABLE issue_review_verdict ADD COLUMN qa_record jsonb;
