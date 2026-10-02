// Cross-device sync for the signed-in account: one sealed snapshot per user.
//
// The body is an opaque AES-GCM blob produced on the device with the user's
// vault passphrase. This route never inspects it and could not read it if it
// tried — that is the point of a privacy-first analytics engine having a
// server at all. It is checked only for shape and size.
//
// Whole-document replace with a SERVER-SIDE compare-and-swap. The server
// cannot merge two blobs it cannot open, and pretending otherwise would
// silently corrupt an event history — so it refuses to merge, and instead
// refuses to overwrite: a PUT declares which remote version it is replacing,
// and the database applies it only if that version is still current.
//
// Doing this check on the client instead left a time-of-check/time-of-use race:
// read updated_at, compare locally, then write unconditionally. Another device
// committing in that window was silently overwritten. See ./_lib/sync-state.js.

import { DatabaseNotConfigured, deleteState, findUserById, readState, writeState } from './_lib/db.js';
import { MissingAuthSecret, readCookies, readSession, SESSION_COOKIE } from './_lib/session.js';

/** A full event history is well under this; past it is abuse, not use. */
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/**
 * Mutating requests must be same-origin. The session cookie is SameSite=Lax,
 * which already stops cross-site POSTs carrying it; this refuses anything that
 * arrives with a foreign Origin as well.
 */
function crossOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}

/**
 * The shape the client promises — this is `EncryptedBlob` from
 * src/privacy/encryption.ts. Kept deliberately strict rather than loosened,
 * because this check is what keeps plaintext out of the column.
 */
function isSealedPayload(value) {
  if (!value || typeof value !== 'object') return false;
  return (
    value.format === 'pulse-encrypted' &&
    value.version === 1 &&
    value.algorithm === 'AES-GCM' &&
    typeof value.salt === 'string' &&
    typeof value.iv === 'string' &&
    typeof value.ciphertext === 'string'
  );
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Stop reading rather than buffering an unbounded upload.
    if (size > MAX_PAYLOAD_BYTES) throw new Error('too-large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export default async function handler(req, res) {
  try {
    const userId = readSession(readCookies(req)[SESSION_COOKIE]);
    if (!userId) return json(res, 401, { error: 'Not signed in' });
    // Resolve every time: a deleted account must not keep writing.
    const user = await findUserById(userId);
    if (!user) return json(res, 401, { error: 'Not signed in' });

    if (req.method === 'GET') {
      return json(res, 200, { state: await readState(user.id) });
    }

    if (req.method === 'PUT') {
      if (crossOrigin(req)) return json(res, 403, { error: 'Cross-origin request refused' });

      let raw;
      try {
        raw = await readBody(req);
      } catch {
        return json(res, 413, { error: 'Snapshot too large' });
      }

      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json(res, 400, { error: 'A JSON object body is required' });
      }
      // Refusing an unsealed payload is a real guard, not a formality: it is
      // what stops a client bug from uploading plaintext personal analytics to
      // a server documented never to hold any.
      if (!isSealedPayload(body && body.payload)) {
        return json(res, 400, { error: 'payload must be an encrypted blob' });
      }

      const version = Number.isInteger(body.version) ? body.version : 1;

      // The client must say which remote version it believes it is replacing.
      // A PUT without it would reintroduce the blind last-writer-wins write
      // this route exists to prevent, so it is refused rather than assumed.
      if (body.expected_updated_at === undefined) {
        return json(res, 428, {
          error: 'expected_updated_at is required',
          updated_at: (await readState(user.id))?.updated_at ?? null,
        });
      }

      const result = await writeState(user.id, body.payload, version, body.expected_updated_at);
      if (result.status === 'conflict') {
        // 409, not 200 with a warning: the write did not happen. Reporting the
        // current version lets the client tell the user what it would have
        // overwritten instead of silently retrying over the top of it.
        return json(res, 409, {
          error: 'Another device updated this account first',
          updated_at: result.updatedAt,
        });
      }
      return json(res, 200, { updated_at: result.updatedAt });
    }

    if (req.method === 'DELETE') {
      if (crossOrigin(req)) return json(res, 403, { error: 'Cross-origin request refused' });
      await deleteState(user.id);
      return json(res, 200, { ok: true });
    }

    res.setHeader('Allow', 'GET, PUT, DELETE');
    return json(res, 405, { error: 'Method not allowed' });
  } catch (error) {
    if (error instanceof DatabaseNotConfigured || error instanceof MissingAuthSecret) {
      return json(res, 503, { error: error.message });
    }
    console.error('[sync] request failed', error);
    return json(res, 500, { error: 'Sync is unavailable' });
  }
}
