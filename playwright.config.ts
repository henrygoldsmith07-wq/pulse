import { defineConfig, devices } from "@playwright/test";

/**
 * Browser-level E2E.
 *
 * The jsdom suite covers structure and ARIA; this one exists for the things
 * jsdom cannot judge — real colour contrast, real focus order, real rendering
 * in both light and dark schemes.
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  use: {
    baseURL: "http://127.0.0.1:4173",
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // Use the browser already present in the environment rather than
        // downloading one pinned to this @playwright/test version.
        ...(process.env.PULSE_CHROMIUM_PATH ? { launchOptions: { executablePath: process.env.PULSE_CHROMIUM_PATH } } : {}),
      },
    },
  ],
  // Two reporters in CI: "github" annotates the run inline so a red step is
  // readable in the checks list without downloading anything, and "html"
  // writes a real report to playwright-report/. With the github reporter
  // alone that directory was never created, so the failure artifact
  // silently did not exist and a red e2e run shipped with no evidence.
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : [["list"], ["html", { open: "never" }]],
  // Per-test traces and error contexts. These are what make a browser
  // failure diagnosable after the fact, and `trace: "on-first-retry"`
  // means a flaky run is visible as a flake rather than only as a red X.
  outputDir: "test-results",
  webServer: {
    // Always builds, in CI as well as locally.
    //
    // An earlier version skipped the build when CI was set, on the assumption
    // the workflow had a separate `npm run build` step. That coupling was
    // invisible in the config and fatal in practice: anyone running the e2e
    // suite by any route other than that one workflow — a fork, a re-run, a
    // local `CI=1` — got a webServer timeout with no bundle to serve and no
    // hint that the bundle was the problem.
    //
    // The build is ~20s against a 180s timeout, so paying for it unconditionally
    // is cheap next to the failure it removes. The workflow still builds first
    // as its own step, purely so a slow cold build reports as a build failure
    // rather than as a webServer timeout.
    command: "npm run build && npm run preview",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
