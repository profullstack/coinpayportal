-- Session JWTs issued before this instant are refused (src/lib/auth/session-revocation.ts).
-- Set by a password reset so it signs out every other browser and device.
alter table public.merchants
  add column if not exists sessions_valid_after timestamptz;
