-- 007_business_hours: structured opening hours, closed dates, the booking buffer, and who confirmed an appointment.
-- Additive only: no existing row changes, and code without Stage 1 ignores these tables and columns.
-- Times are wall-clock times in the business timezone (Asia/Kolkata, set in backend/src/services/schedule/index.ts).
-- No hours are inserted here: until an admin saves them, booking behaves as before (any future time).

-- ISO weekday: 1 = Monday ... 7 = Sunday. One opening range per weekday; a weekday without a row is closed.
CREATE TABLE opening_hours (
  weekday     smallint PRIMARY KEY CHECK (weekday BETWEEN 1 AND 7),
  opens_at    time NOT NULL,
  closes_at   time NOT NULL,
  updated_by  uuid REFERENCES staff_users (id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT opening_hours_valid CHECK (closes_at > opens_at) -- no overnight ranges
);

-- Whole days closed (holidays), as business-local dates. Overrides opening_hours.
CREATE TABLE closed_dates (
  day         date PRIMARY KEY,
  reason      text CHECK (char_length(reason) <= 200),
  created_by  uuid REFERENCES staff_users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Exactly one row: one set of booking rules for the business.
CREATE TABLE booking_settings (
  id              boolean PRIMARY KEY DEFAULT true CHECK (id),
  buffer_minutes  integer NOT NULL DEFAULT 0 CHECK (buffer_minutes BETWEEN 0 AND 240),
  updated_by      uuid REFERENCES staff_users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
INSERT INTO booking_settings DEFAULT VALUES;
CREATE TRIGGER booking_settings_set_updated_at BEFORE UPDATE ON booking_settings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Who confirmed an appointment, and when. Rows confirmed before this migration stay NULL.
ALTER TABLE appointments
  ADD COLUMN confirmed_at timestamptz,
  ADD COLUMN confirmed_by uuid REFERENCES staff_users (id) ON DELETE SET NULL;
