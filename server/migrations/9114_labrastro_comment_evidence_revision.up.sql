-- The public revision is also a concurrency token for pinning and resolving.
-- Keep the lower bound of the current run of metadata-only revisions. NULL
-- means only the exact revision is provable, including all pre-upgrade rows.
SET LOCAL lock_timeout = '2s';
ALTER TABLE comment ADD COLUMN review_unchanged_since bigint;

CREATE FUNCTION labrastro_comment_evidence_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.revision = OLD.revision + 1 AND
       (NEW.resolved_at IS DISTINCT FROM OLD.resolved_at OR NEW.pinned_at IS DISTINCT FROM OLD.pinned_at) THEN
        -- Ignore only the bookkeeping of pin/unpin and resolve/unresolve.
        -- Any other difference, including future fields, breaks the chain.
        OLD.resolved_at := NEW.resolved_at;
        OLD.resolved_by_type := NEW.resolved_by_type;
        OLD.resolved_by_id := NEW.resolved_by_id;
        OLD.pinned_at := NEW.pinned_at;
        OLD.pinned_by_type := NEW.pinned_by_type;
        OLD.pinned_by_id := NEW.pinned_by_id;
        OLD.updated_at := NEW.updated_at;
        OLD.revision := NEW.revision;
        IF NEW IS NOT DISTINCT FROM OLD THEN
            NEW.review_unchanged_since := COALESCE(OLD.review_unchanged_since, NEW.revision - 1);
            RETURN NEW;
        END IF;
    END IF;
    NEW.review_unchanged_since := NULL;
    RETURN NEW;
END $$;

CREATE TRIGGER labrastro_comment_evidence_revision
BEFORE UPDATE OF revision ON comment FOR EACH ROW
WHEN (NEW.revision IS DISTINCT FROM OLD.revision)
EXECUTE FUNCTION labrastro_comment_evidence_revision();
