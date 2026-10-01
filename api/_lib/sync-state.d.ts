/**
 * Types for api/_lib/sync-state.js.
 *
 * The serverless routes in api/ are plain JavaScript on purpose: they run
 * without a build step and are linted like everything else. That means they
 * carry no types of their own, and a TypeScript test that imports one needs
 * them written down here.
 *
 * This is a hand-maintained mirror, so it is declared as the narrow contract
 * the tests actually use rather than a loose escape hatch: a test cannot reach
 * through it into internals that were never meant to be public.
 */

/** A minimal stand-in for the sealed payload shape the route validates. */
export interface SealedPayloadLike {
  format: string;
  version: number;
  algorithm: string;
  salt: string;
  iv: string;
  ciphertext: string;
}

/** The single statement that applies a compare-and-swap, or applies nothing. */
export declare const CAS_STATEMENT: string;

/**
 * A successful swap always yields the new version, so it is typed as a
 * definite string. Only a conflict can leave the remote version unknown (no
 * snapshot at all), which is why null appears on that arm alone.
 */
export type SwapOutcome =
  | { status: "written"; updatedAt: string }
  | { status: "conflict"; updatedAt: string | null };

/**
 * Normalises a client-supplied version token.
 *
 * Returns null for anything that is not a usable instant, which callers treat
 * as "no token supplied" rather than as a value to trust.
 */
export declare function normaliseExpectedVersion(value: unknown): string | null;

/**
 * Applies the compare-and-swap.
 *
 * `query` is injected so the concurrency behaviour is exercised against the
 * real statement rather than a mock of the logic under test.
 */
export declare function compareAndSwapState(
  query: (statement: string, params: unknown[]) => Promise<unknown[]>,
  input: {
    userId: string;
    payload: SealedPayloadLike;
    version: number;
    expected: string | null;
  },
): Promise<SwapOutcome>;

/** The version currently on the server, or null when there is no snapshot. */
export declare function readCurrentVersion(
  query: (statement: string, params: unknown[]) => Promise<unknown[]>,
  userId: string,
): Promise<string | null>;
