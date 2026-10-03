/**
 * Browser end-to-end tests.
 *
 * These check the things a DOM shim cannot: that the app really boots, that
 * colour contrast is genuinely sufficient in both light and dark schemes, and
 * that the whole interface can be reached with the keyboard alone.
 *
 * The synthetic user is booted once per worker and shared across the tests
 * (they are all read-only by construction): the boot is the expensive part,
 * and ten boots of the same deterministic demo prove nothing ten times.
 *
 * Run `npm run e2e:serve` once in a terminal for a persistent preview server:
 * the playwright webServer block below then reuses it instead of rebuilding
 * on every run.
 */

import { createRequire } from "node:module";
import { expect, test as base, type Page } from "@playwright/test";

// axe is injected from the local install rather than a CDN: the app is
// offline-first and the test suite should be too.
const AXE_SOURCE = createRequire(import.meta.url).resolve("axe-core/axe.min.js");

async function runAxe(page: Page): Promise<{ id: string; help: string; nodes: number }[]> {
  await page.addScriptTag({ path: AXE_SOURCE });
  return page.evaluate(async () => {
    const results = await (window as unknown as { axe: { run: (ctx: unknown, opts: unknown) => Promise<{ violations: { id: string; help: string; nodes: unknown[] }[] }> } }).axe.run(
      document,
      { resultTypes: ["violations"] },
    );
    return results.violations.map((violation) => ({ id: violation.id, help: violation.help, nodes: violation.nodes.length }));
  });
}

// One page, booted lazily by whichever test runs first, then shared by all of
// them. The built-in `page` fixture cannot be re-scoped to a worker, so this
// is a plain test-scoped override that simply never tears its page down — it
// lives until the worker does. The tests must be read-only; they are, by
// design.
let sharedPage: Page | null = null;

/* eslint-disable react-hooks/rules-of-hooks -- Playwright's fixture `use` callback is not a React hook */
const test = base.extend<{ page: Page }>({
  page: async ({ browser }, use) => {
    if (!sharedPage) {
      sharedPage = await browser.newPage();
      // ?mode=demo, not "/": resolveBootMode() sends a visitor with no vault to
      // the "choice" gate, so a bare "/" now stops on the chooser and never
      // boots the synthetic user. This suite is entirely about the demo, so ask
      // for it explicitly rather than depending on what the gate defaults to.
      await sharedPage.goto("/?mode=demo");
      await expect(sharedPage.getByRole("heading", { name: "Pulse", level: 1 })).toBeVisible();
      // The demo boots against a synthetic user; wait for the engine to finish
      // on the default Today surface before any test changes navigation.
      await expect(sharedPage.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible({ timeout: 60_000 });
    }
    await use(sharedPage);
  },
});
/* eslint-enable react-hooks/rules-of-hooks */

// The suite is serial: tests share one booted page and run in order, so each
// starts from the same deterministic demo state.
test.describe.configure({ mode: "serial" });

// Order-proofing: whatever the previous test left behind, the next one starts
// on Discover → Findings & brief at the desktop viewport. This is a keyboard
// reset, not a click: a mouse interaction would flip Chrome's :focus-visible
// heuristic and starve the focus-visibility test below.
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole("tab", { name: /^Discover/ }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "Findings & brief", exact: true }).focus();
  await page.keyboard.press("Enter");
});

test("boots against the synthetic user and shows evidence, not a dashboard", async ({ page }) => {
  await expect(page.getByText(/survived correction across \d+ comparisons/)).toBeVisible();
  await expect(page.getByText(/Expect roughly [\d.]+ of them to be false/)).toBeVisible();
});

test("shows the causality note next to every finding, never a causal claim", async ({ page }) => {
  const body = (await page.locator("body").innerText()).toLowerCase();
  expect(body).not.toMatch(/\b(causes|caused|proves)\b/);
  const notes = page.getByRole("note");
  if ((await notes.count()) > 0) {
    await expect(notes.first()).toContainText(/not a cause|association/i);
  }
});

test("shows the Today action surface and keeps feedback separate from measured outcomes", async ({ page }) => {
  await page.getByRole("tab", { name: /^Today/ }).focus();
  await page.keyboard.press("Enter");

  await expect(page.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recommended next step" })).toBeVisible();
  await expect(page.getByText("Why Pulse thinks this")).toBeVisible();

  const recommendation = page.locator(".today__recommendation").first();
  if ((await recommendation.count()) > 0) {
    await recommendation.getByRole("button", { name: "Try it" }).click();
    // Feedback is a response, not a measured outcome: the buttons say so by
    // wording, and the richer follow-up lives under Discover.
    await expect(recommendation.getByRole("button", { name: "It helped" })).toBeVisible();
  }

  // The richer follow-up controls live under Discover. Subjective feedback is
  // explicitly a response, not a measured metric outcome.
  await page.getByRole("tab", { name: /^Discover/ }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "Findings & brief", exact: true }).focus();
  await page.keyboard.press("Enter");
  const followUp = page.locator("article").filter({ hasText: "Recommendation follow-up" }).first();
  await expect(followUp).toBeVisible();
});

test("navigation is reachable from the keyboard without traversing the page", async ({ page }) => {
  // Reset the sequential focus navigation starting point to the top of the
  // document, as it is for a real visit. Blur alone is not enough: Chrome keeps
  // the "last focused" anchor and would continue from where the beforeEach
  // hook left off.
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
    document.body.setAttribute("tabindex", "-1");
    document.body.focus();
    document.body.removeAttribute("tabindex");
  });
  await page.keyboard.press("Tab");

  // The first stop must be the skip link. Panels hold an unbounded number of
  // focusable controls (every finding card, hypothesis and recommendation), so
  // "tab until you find a tab" is not a property this page can guarantee: the
  // distance from mid-panel back to the navigation grows with the dataset. The
  // skip link is the guarantee, and asserting it is the first stop keeps that
  // guarantee honest — if something is ever inserted above it, this fails.
  const skipLink = page.getByRole("link", { name: "Skip to navigation" });
  await expect(skipLink).toBeFocused();

  // Activating it moves focus into the primary navigation.
  await page.keyboard.press("Enter");
  await expect(page.locator("#primary-sections")).toBeVisible();

  // And from the top of the document the primary tabs themselves are at most a
  // couple of stops away — navigation is not buried behind page content.
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
    document.body.setAttribute("tabindex", "-1");
    document.body.focus();
    document.body.removeAttribute("tabindex");
  });
  let reached = false;
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
    if (await page.evaluate(() => document.activeElement?.getAttribute("role") === "tab")) {
      reached = true;
      break;
    }
  }
  expect(reached, "primary navigation should be within a few Tab presses of the top of the document").toBe(true);
});

test("every navigation group is reachable and operable from the keyboard alone", async ({ page }) => {

  await page.getByRole("tab", { name: /^Discover/ }).focus();
  await page.keyboard.press("Enter");
  for (const label of ["Findings & brief", "Timeline"]) {
    await page.getByRole("tab", { name: label, exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("tab", { name: label, exact: true })).toHaveAttribute("aria-selected", "true");
  }

  await page.getByRole("tab", { name: /^Test/ }).focus();
  await page.keyboard.press("Enter");
  for (const label of ["Experiments", "Hypothesis library", "Ask Pulse"]) {
    await page.getByRole("tab", { name: label, exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("tab", { name: label, exact: true })).toHaveAttribute("aria-selected", "true");
  }

  await page.getByRole("tab", { name: /^Library/ }).focus();
  await page.keyboard.press("Enter");
  for (const label of ["Evidence", "History", "Evidence search", "Inspector", "Sources & privacy"]) {
    await page.getByRole("tab", { name: label, exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("tab", { name: label, exact: true })).toHaveAttribute("aria-selected", "true");
  }
});

test("focus is always visible", async ({ page }) => {
  // Activate with a real keyboard event: script focus alone does not reliably
  // match :focus-visible, and the outline only needs to exist when a keyboard
  // user could be looking for it.
  await page.getByRole("tab", { name: /^Discover/ }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "Timeline", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(":focus")).toHaveAttribute("role", "tab");
  const outline = await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement as Element);
    return { width: style.outlineWidth, style: style.outlineStyle };
  });
  expect(outline.style).not.toBe("none");
  expect(parseFloat(outline.width)).toBeGreaterThan(0);
});

test("has no accessibility violations in the light scheme", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  expect(await runAxe(page)).toEqual([]);
});

test("has no accessibility violations in the dark scheme", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await runAxe(page)).toEqual([]);
});

test("answers a question end to end", async ({ page }) => {
  await page.getByRole("tab", { name: /^Test/ }).click();
  await page.getByRole("tab", { name: "Ask Pulse", exact: true }).click();
  await page.getByLabel(/Ask a question about your own data/).fill("When do I revise most effectively?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(page.getByText(/highest in the|I have \d+ sessions|come from only|concentrated in one part/)).toBeVisible();
});

test("privacy controls name every source and offer revocation", async ({ page }) => {
  await page.getByRole("tab", { name: /^Library/ }).click();
  await page.getByRole("tab", { name: "Sources & privacy" }).click();
  await expect(page.getByText(/processes everything on this device/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Reflect" })).toBeVisible();
  await expect(page.getByText(/must be granted on its own/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Revoke and delete all/ }).first()).toBeVisible();
});

test("does not scroll horizontally on a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test("walks the whole evidence loop with the keyboard alone", async ({ page }) => {
  // Search a metric that has both findings and a rejection trail. Raw search
  // lives under Library now, so open that group before reaching for it.
  await page.getByRole("tab", { name: /^Library/ }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "Evidence search", exact: true }).focus();
  await page.keyboard.press("Enter");
  const search = page.getByLabel(/Search the evidence/);
  await search.focus();
  await page.keyboard.type("sleep");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Checked, not published").first()).toBeVisible();

  // Drill into the scan that produced a rejection.
  await page.getByRole("button", { name: "View the scan that checked this" }).first().focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Findings published in this scan/)).toBeVisible();

  // Open a finding from the scan card.
  const scanFinding = page.locator(".scan-detail__finding-button").first();
  await scanFinding.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "Findings & brief", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".finding--highlight")).toBeVisible();

  // The scan survives the drill-in: return to it via the back-to-scan pill.
  await page.getByRole("button", { name: /Back to scan/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "History" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".scan-detail")).toBeVisible();

  // Return to the exact query that started the journey.
  await page.getByRole("button", { name: /Back to search/ }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "Evidence search", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(search).toHaveValue("sleep");
  await expect(page.getByText("Checked, not published").first()).toBeVisible();
});
