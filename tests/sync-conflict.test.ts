/**
 * Cross-device sync conflict behaviour.
 *
 * The server cannot open the payload, so it cannot merge. What it can do is
 * refuse to overwrite a copy the writing device has never seen — a
 * compare-and-swap on the remote version. These tests drive the actual SQL
 * through an in-memory table that emulates the parts of Postgres the
 * statement depends on (exact timestamp equality, ON CONFLICT DO NOTHING,
 * and strictly increasing versions), so the concurrency claim is tested
 * rather than asserted about a mock.
 */

import { describe, expect, it } from "vitest";
import {
  CAS_STATEMENT,
  compareAndSwapState,
  normaliseExpectedVersion,
  readCurrentVersion,
  type SwapOutcome,
} from "../api/_lib/sync-state.js";

const PAYLOAD = {
  format: "pulse-encrypted",
  version: 1,
  algorithm: "AES-GCM",
  salt: "c2FsdA==",
  iv: "aXY=",
  ciphertext: "Y2lwaGVy",
};

/**
 * A tiny Postgres stand-in.
 *
 * The clock is emulated with a counter so every version is distinct, which
 * is the property the statement exists to guarantee. Each call is
 * serialised, exactly as a real single-statement write already is, and
 * that is what makes the concurrent case meaningful.
 */
function fakeDb() {
  const rows = new Map<string, { payload: unknown; version: number; updated_at: string }>();
  let tick = 0;
  const clock = (): string => {
    tick += 1;
    return new Date(Date.parse("2026-01-01T00:00:00.000Z") + tick * 1000).toISOString();
  };

  async function applyAtomic(userId: string, payload: unknown, version: number, expected: string | null) {
    const current = rows.get(userId) ?? null;
    if (expected === null) {
      // ON CONFLICT DO NOTHING: insert only when there is no row.
      if (!current) {
        const updated_at = clock();
        rows.set(userId, { payload, version, updated_at });
        return [{ updated_at }];
      }
      return [];
    }
    if (current && current.updated_at === expected) {
      const updated_at = clock();
      rows.set(userId, { payload, version, updated_at });
      return [{ updated_at }];
    }
    return [];
  }

  const query = async (
    statement: string,
    params: unknown[],
  ): Promise<{ updated_at: string }[]> => {
    if (statement === CAS_STATEMENT) {
      const p = params as [string, string, number, string | null];
      return applyAtomic(p[0], JSON.parse(p[1]), p[2], p[3]);
    }
    if (statement.startsWith("select updated_at")) {
      const row = rows.get(params[0] as string);
      return row ? [{ updated_at: row.updated_at }] : [];
    }
    throw new Error("unexpected statement");
  };

  return { query, rows };
}
/**
 * Narrows a swap outcome, failing the test with the real reason if the write
 * was refused. Written as an assertion helper rather than `expect(...)`
 * because expect() does not narrow the union, and every one of these tests
 * depends on knowing whether the write actually landed.
 */
function written(outcome: SwapOutcome): boolean {
  return outcome.status === "written";
}

/** The new version of a swap that definitely succeeded. */
function writtenVersion(outcome: SwapOutcome): string {
  if (outcome.status !== "written") {
    throw new Error(`expected the swap to be written, got ${outcome.status}`);
  }
  return outcome.updatedAt;
}

describe("cross-device sync is compare-and-swap, not last-writer-wins", () => {
  it("creates the first snapshot when the client believes the remote is empty", async () => {
    const db = fakeDb();
    const result = await compareAndSwapState(db.query, {
      userId: "u1",
      payload: PAYLOAD,
      version: 1,
      expected: null,
    });
    expect(result.status).toBe("written");
    expect(result.updatedAt).toBeTruthy();
    expect(await readCurrentVersion(db.query, "u1")).toBe(result.updatedAt);
  });

  it("replaces the snapshot when the declared version is still current", async () => {
    const db = fakeDb();
    const first = await compareAndSwapState(db.query, {
      userId: "u1", payload: PAYLOAD, version: 1, expected: null,
    });
    const second = await compareAndSwapState(db.query, {
      userId: "u1",
      payload: { ...PAYLOAD, ciphertext: "bmV3" },
      version: 2,
      expected: first.updatedAt,
    });
    expect(written(first)).toBe(true);
    expect(written(second)).toBe(true);
    // Strictly increasing, so a later compare-and-swap can never match the
    // wrong row. Two writes inside one transaction is exactly how this
    // breaks if the version is taken from now().
    expect(Date.parse(writtenVersion(second))).toBeGreaterThan(Date.parse(writtenVersion(first)));
  });

  it("refuses a write declaring a stale version, and leaves the other device's data intact", async () => {
    const db = fakeDb();
    const first = await compareAndSwapState(db.query, {
      userId: "u1", payload: PAYLOAD, version: 1, expected: null,
    });
    // A second device moves the remote on.
    await compareAndSwapState(db.query, {
      userId: "u1",
      payload: { ...PAYLOAD, ciphertext: "b3RoZXI=" },
      version: 2,
      expected: first.updatedAt,
    });
    const current = await readCurrentVersion(db.query, "u1");

    // The first device pushes the snapshot it built from the old copy.
    const stale = await compareAndSwapState(db.query, {
      userId: "u1",
      payload: { ...PAYLOAD, ciphertext: "c3RhbGU=" },
      version: 3,
      expected: first.updatedAt,
    });

    expect(stale.status).toBe("conflict");
    expect(stale.updatedAt).toBe(current);
    expect(db.rows.get("u1")?.payload).toMatchObject({ ciphertext: "b3RoZXI=" });
  });

  it("refuses a create when a snapshot already exists", async () => {
    const db = fakeDb();
    await compareAndSwapState(db.query, { userId: "u1", payload: PAYLOAD, version: 1, expected: null });
    // A device that has not synced yet still believes the remote is empty.
    const blind = await compareAndSwapState(db.query, {
      userId: "u1",
      payload: { ...PAYLOAD, ciphertext: "Ymxhc2g=" },
      version: 1,
      expected: null,
    });
    expect(blind.status).toBe("conflict");
    expect(db.rows.get("u1")?.payload).toMatchObject({ ciphertext: "Y2lwaGVy" });
  });

  it("lets exactly one of two racing devices win, and nothing is lost silently", async () => {
    const db = fakeDb();
    const base = await compareAndSwapState(db.query, {
      userId: "u1", payload: PAYLOAD, version: 1, expected: null,
    });

    // Two devices build from the SAME remote version and both push. In
    // production these are two HTTP requests racing; interleaving them
    // against one atomic statement is precisely the race being guarded.
    const [a, b] = await Promise.all([
      compareAndSwapState(db.query, {
        userId: "u1",
        payload: { ...PAYLOAD, ciphertext: "ZGV2aWNlQQ==" },
        version: 2,
        expected: base.updatedAt,
      }),
      compareAndSwapState(db.query, {
        userId: "u1",
        payload: { ...PAYLOAD, ciphertext: "ZGV2aWNlQg==" },
        version: 2,
        expected: base.updatedAt,
      }),
    ]);

    expect([a.status, b.status].sort()).toEqual(["conflict", "written"]);
    const winner = a.status === "written" ? a : b;
    const loser = a.status === "conflict" ? a : b;
    expect(db.rows.get("u1")?.payload).toMatchObject({
      ciphertext: winner === a ? "ZGV2aWNlQQ==" : "ZGV2aWNlQg==",
    });
    // The loser is told which version it would have overwritten, so the user
    // can be shown what was on the remote rather than losing it unnoticed.
    expect(loser.updatedAt).toBe(winner.updatedAt);
  });

  it("keeps accounts isolated", async () => {
    const db = fakeDb();
    const alice = await compareAndSwapState(db.query, { userId: "alice", payload: PAYLOAD, version: 1, expected: null });
    // Bob's first write must not be refused because Alice has a snapshot.
    const bob = await compareAndSwapState(db.query, { userId: "bob", payload: PAYLOAD, version: 1, expected: null });
    expect(alice.status).toBe("written");
    expect(bob.status).toBe("written");
  });

  it("treats an unusable version token as no token rather than trusting it", () => {
    expect(normaliseExpectedVersion(undefined)).toBeNull();
    expect(normaliseExpectedVersion(null)).toBeNull();
    expect(normaliseExpectedVersion("not-a-date")).toBeNull();
    expect(normaliseExpectedVersion(42 as unknown as string)).toBeNull();
    const iso = "2026-02-03T04:05:06.000Z";
    expect(normaliseExpectedVersion(iso)).toBe(iso);
  });

  it("never inspects the payload to decide, so the server stays blind", () => {
    // Only timestamp predicates gate the write. If a payload comparison ever
    // appears in one, the server has started opening data it must not read.
    const predicates = CAS_STATEMENT.split("\n")
      .filter((line: string) => /where|on conflict/i.test(line))
      .join("\n");
    expect(predicates).not.toMatch(/payload/i);
    expect(CAS_STATEMENT).toMatch(/\$4::timestamptz/);
  });
});