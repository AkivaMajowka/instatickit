-- The product is now InstaticKit: the setting that lets the audited paths change
-- an INSTATIC_SECRET_KEY row is renamed to match (see 0001_integrity_triggers).
CREATE OR REPLACE FUNCTION protect_instance_secret_key() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.secret_name = 'INSTATIC_SECRET_KEY'
     AND coalesce(current_setting('instatickit.allow_instance_key_change', true), '') <> 'on' THEN
    RAISE EXCEPTION 'INSTATIC_SECRET_KEY is write-once for instance %', OLD.instance_id;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
