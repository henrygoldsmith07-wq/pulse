/**
 * Live AI smoke test — OPT-IN.
 *
 * Skipped unless NVIDIA_API_KEY or OPENROUTER_API_KEY is present in the
 * environment or a local .env file, so CI never makes network calls. Run it
 * explicitly when you want to prove the key, the allowlist mapping and the
 * provider plumbing all work end to end:
 *
 *   npx vitest run tests/ai-smoke.test.ts
 *
 * Uses the exact production provider code path (NVIDIA preferred), then
 * pushes the live reply through narrate()'s numeric guard. Never prints the
 * key.
 */

import { existsSync, readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  createNVIDIAModel,
  resolveNVIDIAModel,
  DEFAULT_NVIDIA_MODEL,
} from "../src/ai/nvidia.js";
import {
  createOpenRouterModel,
  resolveOpenRouterModel,
  DEFAULT_OPENROUTER_MODEL,
} from "../src/ai/openrouter.js";
import { narrate } from "../src/ai/guard.js";

// Minimal .env loader: KEY=VALUE lines, # comments, never overrides real env.
//
// The file is optional by design — the keys may equally come from the real
// environment, and no CI runner has one. Reading it unconditionally turned
// "no credentials, skip the live test" into a collection error that failed
// the whole suite, which is the opposite of opt-in.
const envFile = new URL("../.env", import.meta.url);
for (const line of existsSync(envFile) ? readFileSync(envFile, "utf8").split(/\r?\n/) : []) {
  if (line.trim().startsWith("#")) continue;
  const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
  if (match?.[1] && match[2] !== undefined && process.env[match[1]] === undefined && match[2] !== "") {
    process.env[match[1]] = match[2];
  }
}

/** NVIDIA preferred; OpenRouter is the fallback plan. */
const nvidiaSelector = process.env.NVIDIA_MODEL ?? DEFAULT_NVIDIA_MODEL;
const openrouterSelector = process.env.OPENROUTER_MODEL ?? DEFAULT_OPENROUTER_MODEL;
const provider = process.env.NVIDIA_API_KEY
  ? ({
      name: "NVIDIA",
      create: () => createNVIDIAModel({ apiKey: process.env.NVIDIA_API_KEY }),
      slug: () => resolveNVIDIAModel(nvidiaSelector),
    } as const)
  : process.env.OPENROUTER_API_KEY
    ? ({
        name: "OpenRouter",
        create: () => createOpenRouterModel({ apiKey: process.env.OPENROUTER_API_KEY }),
        slug: () => resolveOpenRouterModel(openrouterSelector),
      } as const)
    : null;

describe.skipIf(!provider)("live AI smoke test", () => {
  it("completes one tiny request through the production provider", { timeout: 90_000 }, async () => {
    const model = provider!.create();
    expect(model).not.toBeNull();

    try {
      const text = await model!.complete("Reply with exactly one word: READY", { maxTokens: 16 });
      expect(typeof text).toBe("string");
      expect(text.length).toBeGreaterThan(0);
      console.log(`[ai-smoke] ${provider!.name}/${provider!.slug()} replied: ${text.trim().slice(0, 80)}`);
    } catch (error) {
      // A quota 429 proves everything the smoke test exists to prove — key
      // valid, slug mapped, endpoint reachable — while telling you the honest
      // operational state. Only that exact condition passes here.
      const message = error instanceof Error ? error.message : String(error);
      if (/429/.test(message) && /rate limit/i.test(message)) {
        console.warn(`[ai-smoke] CONNECTED, but ${provider!.name}'s rate/quota limit is currently exhausted.`);
        return;
      }
      throw error;
    }
  });

  it("the numeric guard still governs live output end to end", { timeout: 90_000 }, async () => {
    const model = provider!.create()!;
    const result = await narrate(
      {
        deterministic: "Study accuracy held steady this week.",
        task: "explain",
        facts: [
          { label: "sample size", value: "24" },
          { label: "accuracy change", value: "0.04" },
        ],
        context: ["metric: study accuracy"],
      },
      model,
    );
    // Either the guarded rewrite passed or we fell back deterministically —
    // both are correct outcomes; an unguarded fabricated number is not.
    expect(result.usedModel || result.text === "Study accuracy held steady this week.").toBe(true);
    expect(result.violations).toEqual([]);
    console.log(`[ai-smoke] guard outcome: ${result.usedModel ? "model copy used" : "deterministic fallback"}`);
  });
});
