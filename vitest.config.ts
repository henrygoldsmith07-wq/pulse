import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { availableParallelism, cpus } from "node:os";
import { fileURLToPath } from "node:url";

const alias = { "@": fileURLToPath(new URL("./src", import.meta.url)) };

/**
 * Leave a core free for the test runner itself.
 *
 * The default is `cpus() - 1` workers, which on a busy machine means every core
 * is running CPU-bound tests. The runner's own RPC to its workers — the channel
 * that reports each task's progress — then times out, and Vitest fails the run
 * with `[vitest-worker]: Timeout calling "onTaskUpdate"` even though every
 * single test passed. That is a false red, and it happened often enough here
 * to be worth designing out rather than re-running until it goes away.
 *
 * So: one worker fewer than the default, which on a 4-core box is 2 rather
 * than 3, and on a 2-core CI runner is still 1. `availableParallelism` respects
 * container CPU limits where `cpus()` reports the host's.
 */
const maxWorkers = Math.max(1, Math.min(availableParallelism(), cpus().length) - 2);

export default defineConfig({
  test: {
    maxWorkers,
    // Two projects rather than one: the analytics engine is framework-free and
    // runs in plain Node, and only the UI tests pay for a DOM.
    projects: [
      {
        plugins: [react()],
        resolve: { alias },
        test: {
          name: "engine",
          globals: true,
          environment: "node",
          include: ["tests/**/*.test.ts"],
          testTimeout: 30_000,
          // The same busy-machine problem applies to setup: the UI suite's
          // `beforeAll` builds a 180-day synthetic person, which can outrun
          // the 10s default on a loaded machine. A hook that timed out is a
          // false red for the same reason a saturated worker is — so the
          // hook gets the same budget the test itself gets.
          hookTimeout: 30_000,
        },
      },
      {
        plugins: [react()],
        resolve: { alias },
        test: {
          name: "ui",
          globals: true,
          environment: "jsdom",
          include: ["tests/**/*.test.tsx"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
