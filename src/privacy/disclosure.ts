/**
 * Disclosure control for research exports.
 *
 * Aggregate rows can still identify people: a cell holding one or two
 * respondents is a fact about those individuals wearing a statistical
 * costume. Two standard controls live here:
 *
 *   - `suppressSmallCells` removes published rows whose count falls below a
 *     minimum cell size, so nothing ships that is small enough to be
 *     someone;
 *   - `kAnonymityCheck` verifies that every equivalence class of
 *     quasi-identifiers in a dataset holds at least k records — the QA gate
 *     an export must pass before it can claim to be de-identified.
 *
 * Both are deliberately conservative. Suppression drops the row entirely;
 * complementary suppression (also removing a neighbouring large row so the
 * dropped small cell cannot be recovered by subtraction from totals) is OUT
 * OF SCOPE here and callers who need it must not publish grand totals
 * alongside suppressed rows. `kAnonymityCheck` fails closed: no rows means
 * no verdict of safety.
 */

export const DEFAULT_MIN_CELL = 5;

export const DEFAULT_K = 3;

export interface SuppressionOptions {
  /** Minimum count a row needs to publish. Default {@link DEFAULT_MIN_CELL}. */
  minCell?: number;
}

export interface SuppressionResult<T> {
  /** Rows with n >= minCell, input order preserved. */
  published: T[];
  /** How many rows were withheld. */
  suppressed: number;
  /**
   * Machine-readable rule statement shipped alongside the result so the
   * export itself documents the suppression applied to it.
   */
  rule: string;
}

/**
 * Drops every row whose `n` is below `minCell`.
 *
 * Strategy (pinned): DROP the offending row outright rather than rounding,
 * redacting or aggregating it — a rounded "≤4" still tells the reader there
 * are up to four people, which for rare conditions can be identifying on
 * its own. Order is preserved because row order may itself be data.
 * Complementary suppression is out of scope: see module header.
 */
export function suppressSmallCells<T extends { n: number }>(
  rows: readonly T[],
  options: SuppressionOptions = {},
): SuppressionResult<T> {
  const minCell = options.minCell ?? DEFAULT_MIN_CELL;
  if (!Number.isInteger(minCell) || minCell < 1) {
    throw new Error("minCell must be a positive integer");
  }
  const published = rows.filter((row) => row.n >= minCell).map((row) => ({ ...row }));
  const suppressed = rows.length - published.length;
  return {
    published,
    suppressed,
    rule: `cells with n < ${minCell} are dropped (min-cell=${minCell}); complementary suppression not applied`,
  };
}

/** One candidate row carrying its quasi-identifier values. */
export interface QuasiIdentifiedRow {
  quasi: readonly string[];
}

export interface KAnonymityVerdict {
  /** The k the check was run against. */
  k: number;
  /** Number of distinct equivalence classes found. */
  classes: number;
  /** Size of the smallest equivalence class; 0 when there are no rows. */
  smallestClassSize: number;
  /** True only when smallestClassSize >= k AND at least one class exists. */
  passes: boolean;
}

/**
 * Groups rows into equivalence classes by their full quasi-identifier tuple
 * and reports the smallest class size against k.
 *
 * Fails closed: zero rows yield `smallestClassSize: 0` and a failing
 * verdict, because "no data" must never masquerade as "safe data" in an
 * export QA gate. Values are joined verbatim (order-sensitive) when forming
 * tuples — two rows match only when their quasi arrays are identical
 * element-for-element.
 */
export function kAnonymityCheck(
  rows: readonly QuasiIdentifiedRow[],
  k: number = DEFAULT_K,
): KAnonymityVerdict {
  if (!Number.isInteger(k) || k < 1) {
    throw new Error("k must be a positive integer");
  }
  const classSizes = new Map<string, number>();
  for (const row of rows) {
    const key = row.quasi.join("\u0000");
    classSizes.set(key, (classSizes.get(key) ?? 0) + 1);
  }
  let smallest = Number.POSITIVE_INFINITY;
  for (const size of classSizes.values()) {
    if (size < smallest) smallest = size;
  }
  const smallestClassSize = classSizes.size === 0 ? 0 : smallest;
  return { k, classes: classSizes.size, smallestClassSize, passes: classSizes.size > 0 && smallestClassSize >= k };
}
