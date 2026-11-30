-- 008_business_audit_events: an append-only record of who changed business-wide settings (opening hours, the booking
-- buffer, closed dates). Separate from conversation_events (004), which is about one conversation. Additive only.
--
-- Policy
-- - Events cannot be updated, deleted or truncated, with no maintenance bypass: these rows hold no customer data, so
--   there is nothing a data-protection request would need to erase.
-- - A staff member with business audit history cannot be deleted (RESTRICT): deactivate them
--   (UPDATE staff_users SET is_active = false) instead.
-- - details holds before/after setting values only: never secrets, message contents or customer details.
-- Like 005, this protects against accidental and application-level changes, not against the database owner.

CREATE TABLE business_audit_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id    uuid NOT NULL REFERENCES staff_users (id) ON DELETE RESTRICT,
  action      text NOT NULL CHECK (action IN ('opening_hours_replaced', 'booking_buffer_changed', 'closed_date_added', 'closed_date_removed')),
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX business_audit_events_created_at_idx ON business_audit_events (created_at);
CREATE INDEX business_audit_events_staff_id_idx ON business_audit_events (staff_id);

CREATE FUNCTION business_audit_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'business_audit_events is append-only (% refused)', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER business_audit_events_no_update BEFORE UPDATE ON business_audit_events
  FOR EACH ROW EXECUTE FUNCTION business_audit_events_append_only();
CREATE TRIGGER business_audit_events_no_delete BEFORE DELETE ON business_audit_events
  FOR EACH ROW EXECUTE FUNCTION business_audit_events_append_only();
CREATE TRIGGER business_audit_events_no_truncate BEFORE TRUNCATE ON business_audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION business_audit_events_append_only();
