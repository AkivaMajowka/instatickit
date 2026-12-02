-- Rules the application must not be able to break by accident.

-- Audit and operation logs are append-only (security baseline item 8).
CREATE FUNCTION reject_append_only_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER activity_events_append_only
BEFORE UPDATE OR DELETE ON activity_events
FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint
CREATE TRIGGER operation_logs_append_only
BEFORE UPDATE OR DELETE ON operation_logs
FOR EACH ROW EXECUTE FUNCTION reject_append_only_change();
--> statement-breakpoint

-- INSTATIC_SECRET_KEY is generated once per instance and must survive every
-- redeploy: Instatic encrypts reversible secrets with it and stores its
-- fingerprint on each row. Changing or deleting it is only allowed inside a
-- transaction that has run
--   SELECT set_config('studio_hq.allow_instance_key_change', 'on', true)
-- which only the audited restore and data-destruction paths do.
CREATE FUNCTION protect_instance_secret_key() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.secret_name = 'INSTATIC_SECRET_KEY'
     AND coalesce(current_setting('studio_hq.allow_instance_key_change', true), '') <> 'on' THEN
    RAISE EXCEPTION 'INSTATIC_SECRET_KEY is write-once for instance %', OLD.instance_id;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER instance_secrets_protect_key
BEFORE UPDATE OR DELETE ON instance_secrets
FOR EACH ROW EXECUTE FUNCTION protect_instance_secret_key();
