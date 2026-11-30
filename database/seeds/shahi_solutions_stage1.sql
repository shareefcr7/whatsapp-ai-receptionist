-- Shahi Solutions: Stage 1 business setup. OPTIONAL and run by hand, after migrations 007 and 008 (it is not a migration).
-- The same can be entered in the dashboard: Business Information, Services and Opening Hours.
-- WARNING: it OVERWRITES existing configuration. Review and approve these changes for the target database first:
--   - overwrites the title and content of the four business profile entries below;
--   - sets services with the five names below to 30 minutes and active (also a deactivated one);
--   - replaces Monday to Saturday opening hours with 10:00-17:00 and DELETES the Sunday opening-hours row;
--   - sets the booking buffer to 0.
-- It does not delete or change appointments, closed dates, customers or conversations. It writes the tables directly,
-- so none of this is recorded in business_audit_events. Re-running applies the same values again (no duplicates) and
-- undoes later dashboard edits to these settings.
-- New profile entries are created unpublished; existing entries keep their published state, so a published one shows
-- the new text to the AI at once.
BEGIN;

-- Business profile (Business Information page). Existing title and content are overwritten; the published flag is kept.
INSERT INTO business_info (key, category, title, content, is_published) VALUES
  ('business_name',        'profile', 'Business name', 'Shahi Solutions', false),
  ('business_description', 'profile', 'Description',   'Software Company', false),
  ('business_address',     'profile', 'Address',       E'Hilite Business Park, Calicut\nTower 2, 1st Floor\nRoom No. 2105', false),
  ('working_hours',        'profile', 'Working hours', E'Monday to Saturday: 10:00 AM to 5:00 PM (IST)\nSunday: Closed', false)
ON CONFLICT (key) DO UPDATE SET title = EXCLUDED.title, content = EXCLUDED.content;

-- Appointment purposes, 30 minutes each. Existing services with these names are changed to 30 minutes and reactivated.
INSERT INTO services (name, duration_minutes, is_active) VALUES
  ('Software Demo / Product Discussion',           30, true),
  ('New Project Consultation',                     30, true),
  ('Website / Application Development Discussion', 30, true),
  ('Technical Support Meeting',                    30, true),
  ('General Business Enquiry',                     30, true)
ON CONFLICT (name) DO UPDATE SET duration_minutes = 30, is_active = true;

-- Monday (1) to Saturday (6), 10:00 to 17:00 Asia/Kolkata, replacing existing hours. Any Sunday (7) row is deleted, so Sunday is closed.
INSERT INTO opening_hours (weekday, opens_at, closes_at)
SELECT d, '10:00', '17:00' FROM generate_series(1, 6) AS d
ON CONFLICT (weekday) DO UPDATE SET opens_at = EXCLUDED.opens_at, closes_at = EXCLUDED.closes_at, updated_at = now();
DELETE FROM opening_hours WHERE weekday = 7;

UPDATE booking_settings SET buffer_minutes = 0;

COMMIT;
