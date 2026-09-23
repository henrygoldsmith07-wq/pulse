-- Accounts and cross-device sync for Pulse.
--
-- Pulse was local-first with no backend at all. This adds the smallest schema
-- that makes a Google account meaningful across devices, WITHOUT weakening the
-- property the app is built on:
--
--   the server stores ciphertext it cannot read.
--
-- Event data is encrypted on the device with the user's vault passphrase
-- (AES-GCM, PBKDF2) before it is ever sent. Nothing here can be decrypted by
-- this server, by the database, or by anyone reading a backup of it.

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  -- Google's stable subject claim. Preferred over email when matching, because
  -- it survives the user changing the address on their Google account.
  google_sub text unique,
  name text,
  image text,
  created_at timestamptz not null default now()
);

-- One row per user holding one sealed snapshot.
--
-- Conflict handling is last-writer-wins on `updated_at`, decided by the client.
-- The server does not merge: it cannot read the blob, so it has no way to, and
-- a wrong merge would silently corrupt an event history.
create table if not exists user_state (
  user_id uuid primary key references users (id) on delete cascade,
  -- AES-GCM ciphertext plus the IV and salt needed to derive the key.
  payload jsonb not null,
  updated_at timestamptz not null default now(),
  -- Schema version of the snapshot, so a newer client can migrate an old one.
  version integer not null default 1
);

create index if not exists user_state_updated_idx on user_state (updated_at desc);
