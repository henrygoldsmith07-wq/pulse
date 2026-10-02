/**
 * Compare-and-swap for the synced snapshot.
 *
 * The conflict rule cannot live in the route, and it cannot live only in the
 * client either. The original arrangement had the client read `updated_at`,
 * compare it locally, and then PUT an unconditional upsert. Between that read
 * and that write another device can commit, and the write silently destroys a
 * copy this device has never seen. That is a textbook time-of-check to
 * time-of-use race, and for an event history it is silent data loss rather than
 * a merge conflict somebody notices.
 *
 * So the check moves into the statement that does the writing. The client
 * declares which remote version it believes it is replacing; the database
 * applies the change only if that is still the current version. Exactly one of
 * two racing writers wins, and the loser is told rather than overwriting
 * anything.
 *
 * The server still cannot read the payload. These statements treat `payload`
 * as an opaque jsonb value: they compare timestamps, never contents.
 */

/**
 * A single statement that either installs the new snapshot or does nothing.
 *
 * Two arms, because the two cases are genuinely different:
 *
 *  - `expected` is null: the client believes there is nothing on the server.
 *    INSERT ... ON CONFLICT DO NOTHING inserts only if no row exists. If one
 *    does, this arm yields nothing and the write is correctly refused.
 *
 *  - `expected` is a timestamp: the client is replacing a specific version.
 *    UPDATE ... WHERE updated_at = expected touches only that version. If
 *    another device has since written, the WHERE matches nothing and again the
 *    write is refused.
 *
 * The new `updated_at` is deliberately two things rather than one:
 *
 *   GREATEST(clock_timestamp(), updated_at + 1 microsecond)
 *
 * `now()` is TRANSACTION time: it is constant for every statement inside a
 * transaction, so two writes in one transaction would receive the same version
 * and a later compare-and-swap would wrongly succeed. `clock_timestamp()` is
 * the real wall clock and moves between statements.
 *
 * The +1 microsecond floor covers the remaining case: a write that lands within
 * the clock's resolution of its predecessor. Forcing a strictly increasing
 * version means "the current version" is never ambiguous, so a compare-and-swap
 * can never match the wrong row.
 *
 * Returns the new version, or null when the swap was refused.
 */
export const CAS_STATEMENT = `
with current as (
  select updated_at from user_state where user_id = $1
),
updated as (
  update user_state
     set payload = $2,
         version = $3,
         updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
   where user_id = $1
     and updated_at = $4::timestamptz
  returning updated_at
),
inserted as (
  insert into user_state (user_id, payload, version, updated_at)
  select $1, $2, $3, greatest(clock_timestamp(), $4::timestamptz)
   where $4::timestamptz is null
     and not exists (select 1 from current)
  on conflict (user_id) do nothing
  returning updated_at
)
select updated_at from updated
union all
select updated_at from inserted
`;

/**
 * Validates the version token a client claims to be replacing.
 *
 * Returns the normalised ISO string, or null when the field is absent or not a
 * usable instant. Callers must treat null as "create" ONLY when they intend to;
 * the route decides that from the body, not from this function.
 */
export function normaliseExpectedVersion(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  // Round-trip through the ISO form so the comparison is against the same
  // textual shape Postgres will hand back, rather than whatever precision and
  // zone the client happened to send.
  return new Date(parsed).toISOString();
}

/**
 * Runs the compare-and-swap and reports what actually happened.
 *
 * `query` is injected so the concurrency behaviour can be tested against a
 * real statement rather than a mock of the logic under test.
 *
 * Returns one of:
 *   - { status: 'written', updatedAt }
 *   - { status: 'conflict', updatedAt }  — updatedAt is the CURRENT remote
 *     version, so the client can show the user what it would have overwritten.
 */
export async function compareAndSwapState(query, { userId, payload, version, expected }) {
  const rows = await query(CAS_STATEMENT, [userId, JSON.stringify(payload), version, expected]);
  if (rows && rows.length > 0) {
    return { status: 'written', updatedAt: rows[0].updated_at };
  }
  return { status: 'conflict', updatedAt: await readCurrentVersion(query, userId) };
}

/** The version currently on the server, or null when there is no snapshot. */
export async function readCurrentVersion(query, userId) {
  const rows = await query('select updated_at from user_state where user_id = $1', [userId]);
  return rows && rows[0] ? rows[0].updated_at : null;
}
