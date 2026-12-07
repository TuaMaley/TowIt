-- Message delivery: each outbox row is sent once, retried with back-off, or marked failed.
ALTER TABLE notifications
  ADD COLUMN to_phone        text,
  ADD COLUMN title           text,
  ADD COLUMN status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  ADD COLUMN attempts        int NOT NULL DEFAULT 0,
  ADD COLUMN last_error      text,
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN expires_at      timestamptz;

-- Anything queued before this migration is stale; don't send it.
UPDATE notifications SET status = 'skipped' WHERE sent_at IS NULL;
UPDATE notifications SET status = 'sent' WHERE sent_at IS NOT NULL;

CREATE INDEX notifications_due_idx ON notifications (status, next_attempt_at);

-- Phones and tablets registered for push notifications (Firebase Cloud Messaging tokens)
CREATE TABLE user_devices (
  token         text PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users(id),
  platform      text NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_devices_user_idx ON user_devices (user_id);
