#!/usr/bin/env node
/**
 * Should this push be skipped?
 *
 * This script came from the Ruflo monorepo, where Pulse lived at
 * `apps/pulse` beside a dozen other apps and a push that touched only, say,
 * `apps/arise/` should not have rebuilt Pulse's deployment. It decides that by
 * asking git what the commit changed.
 *
 * Pulse is now its own repository, so the question has no meaningful answer:
 * every commit in this repo is a Pulse commit. Exiting 0 here would tell
 * Vercel to skip the build, which would be wrong every single time — so this
 * always exits 1, meaning "never skip".
 *
 * The file exists at all because `vercel.json` names it, and a config key
 * pointing at a file that is not there is a deploy waiting to fail for a
 * reason nobody can find. If this app is ever folded back into a monorepo,
 * this is the script that learns to answer the question again.
 *
 * Exit codes: 0 = skip the build, non-zero = build.
 */

import { execSync } from "node:child_process";

const PROJECT = "pulse";

function changedFiles() {
  try {
    // The commit range Vercel builds. Falls back to "everything that just
    // changed" when there is no range to speak of, which is the safe answer:
    // an empty list would mean "nothing changed, skip it", and a build that
    // never runs is a deploy that never happens.
    const range = process.env.VERCEL_GIT_COMMIT_REF
      ? `${process.env.VERCEL_GIT_PREVIOUS_SHA ?? ""}..${process.env.VERCEL_GIT_COMMIT_SHA ?? "HEAD"}`
      : "HEAD~1..HEAD";
    const output = execSync(`git diff --name-only ${range}`, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return output.split("\n").filter(Boolean);
  } catch {
    return null;
  }
}

const files = changedFiles();

if (files === null) {
  // Could not ask git. Build: a deploy that fails loudly is recoverable, and
  // one that silently never happens is not.
  console.error(`[vercel-ignore] could not determine what changed — building ${PROJECT}.`);
  process.exit(1);
}

// Pulse is standalone: nothing here is "another project".
console.log(`[vercel-ignore] ${files.length} file(s) changed; ${PROJECT} is its own repository, so it always builds.`);
process.exit(1);
