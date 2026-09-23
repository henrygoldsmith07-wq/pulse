import { describe, expect, it } from "vitest";
import { magnitudeForD, magnitudeForR } from "../src/statistics/effects";

describe("effect magnitude evidence contracts", () => {
  it("preserves Cohen d magnitude thresholds and symmetry", () => {
    expect(magnitudeForD(0)).toBe("negligible");
    expect(magnitudeForD(0.2)).toBe("small");
    expect(magnitudeForD(-0.5)).toBe("moderate");
    expect(magnitudeForD(0.8)).toBe("large");
  });

  it.each([NaN, Infinity, -Infinity])("rejects non-finite standardized effects (%s)", (d) => {
    expect(() => magnitudeForD(d)).toThrow(/finite/);
  });

  it("preserves correlation magnitude thresholds and exact domain boundaries", () => {
    expect(magnitudeForR(0)).toBe("negligible");
    expect(magnitudeForR(0.1)).toBe("small");
    expect(magnitudeForR(-0.3)).toBe("moderate");
    expect(magnitudeForR(0.5)).toBe("large");
    expect(magnitudeForR(-1)).toBe("large");
    expect(magnitudeForR(1)).toBe("large");
  });

  it.each([NaN, Infinity, -Infinity])("rejects non-finite correlation effects (%s)", (r) => {
    expect(() => magnitudeForR(r)).toThrow(/finite/);
  });

  it.each([-1.0000001, 1.0000001, -2, 2])("rejects correlations outside [-1, 1] (%s)", (r) => {
    expect(() => magnitudeForR(r)).toThrow(/between -1 and 1/);
  });
});
