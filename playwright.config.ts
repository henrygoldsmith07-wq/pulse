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
    // CI builds in its own step so the build is not inside this timeout; the
    // local run still builds here so `npx playwright test` works standalone.
    command: process.env.CI ? "npm run preview" : "npm run build && npm run preview",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
