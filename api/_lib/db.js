// Postgres access for accounts and sync.
//
// The database is optional: with no DATABASE_URL the app runs exactly as it
// always has — local-first on IndexedDB, no accounts, nothing server-side.
// Every helper throws DatabaseNotConfigured, which the routes turn into a
// clear 503 rather than a stack trace.

import { neon } from '@neondatabase/serverless';
import { compareAndSwapState, normaliseExpectedVersion } from './sync-state.js';

export class DatabaseNotConfigured extends Error {
  constructor() {
    super(
      'Accounts are not configured for this deployment. Set DATABASE_URL to a ' +
        'pooled Postgres connection string to enable sign-in and sync.',
    );
    this.name = 'DatabaseNotConfigured';
  }
}

export function isDatabaseConfigured() {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
}

let client = null;

function sql() {
  const url = process.env.DATABASE_URL && process.env.DATABASE_URL.trim();
  if (!url) throw new DatabaseNotConfigured();
  // Connect lazily so importing this module never opens a connection.
  if (!client) client = neon(url);
  return client;
}

export async function queryRows(text, params = []) {
  return sql().query(text, params);
}

/**
 * Resolves the app user behind a verified Google profile, creating or linking
 * one as needed.
 *
 * Matching is by google_sub first — it survives the user changing the address
 * on their Google account — then by email. Email is only trusted as a link key
 * because the caller has already verified Google marked it verified.
 *
 * One statement, so two concurrent first sign-ins cannot both insert.
 */
export async function upsertGoogleUser(profile) {
  const email = String(profile.email).trim().toLowerCase();
  const rows = await queryRows(
    `WITH linked AS (
       UPDATE users SET name = COALESCE($3, name), image = COALESCE($4, image)
        WHERE google_sub = $2
        RETURNING *
     ), inserted AS (
       INSERT INTO users (email, google_sub, name, image)
       SELECT $1, $2, $3, $4
        WHERE NOT EXISTS (SELECT 1 FROM linked)
       ON CONFLICT (email) DO UPDATE
          SET google_sub = EXCLUDED.google_sub,
              name = COALESCE(users.name, EXCLUDED.name),
              image = COALESCE(users.image, EXCLUDED.image)
       RETURNING *
     )
     SELECT * FROM linked
     UNION ALL
     SELECT * FROM inserted`,
    [email, profile.sub, profile.name ?? null, profile.image ?? null],
  );
  if (!rows[0]) throw new Error('Could not resolve a Google account');
  return rows[0];
}

export async function findUserById(id) {
  const rows = await queryRows('select * from users where id = $1', [id]);
  return rows[0] ?? null;
}

export async function readState(userId) {
  const rows = await queryRows(
    'select payload, updated_at, version from user_state where user_id = $1',
    [userId],
  );
  return rows[0] ?? null;
}

/**
 * Replaces this account's snapshot, but only if it is still the version the
 * caller said it was replacing.
 *
 * Whole-document overwrite: the server cannot merge two blobs it cannot read,
 * and a wrong merge would silently corrupt an event history. What it CAN do is
 * refuse to overwrite a copy the writer has never seen — which is why the
 * conditional update lives here, in the statement, rather than in the client.
 *
 * See ./sync-state.js for why the timestamp is written the way it is.
 */
export async function writeState(userId, payload, version, expectedUpdatedAt) {
  return compareAndSwapState(queryRows, {
    userId,
    payload,
    version,
    expected: normaliseExpectedVersion(expectedUpdatedAt),
  });
}

export async function deleteState(userId) {
  await queryRows('delete from user_state where user_id = $1', [userId]);
}
