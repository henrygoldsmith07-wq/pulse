#!/usr/bin/env node
/**
 * The ecosystem shell: every app on one origin.
 *
 * Pulse's same-origin connectors read a sibling app's `localStorage` key. That
 * only works if the two share an origin — one scheme, host *and port*. Run the
 * apps separately and each gets its own storage, so Pulse can see none of them
 * and every connection silently reads nothing. Worse, Arise's dev server and
 * Pulse's both want port 5173, so they cannot even run at the same time.
 *
 * So this builds each app and serves them all from one origin under a path
 * prefix:
 *
 *     http://127.0.0.1:5173/          Pulse
 *     http://127.0.0.1:5173/arise/    Arise
 *
 * Both build with `base: "./"`, so their bundles resolve their assets
 * relative to wherever they are served — which is the whole reason that
 * relative base exists.
 *
 * Pulse and Arise's storage keys differ, so nothing collides inside the one
 * `localStorage`; Arise keeps its whole store in IndexedDB anyway and leaves
 * only a pointer in `localStorage`.
 *
 * Usage:
 *   node scripts/ecosystem-shell.mjs            # build + serve
 *   node scripts/ecosystem-shell.mjs --no-build # serve what is already built
 *
 * No dependencies: Node's http and fs only, so it runs before `npm install`.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = "127.0.0.1";
const PORT = Number(process.env.PULSE_SHELL_PORT ?? 5173);

const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

/** The apps to serve, and where each one's build output lives. */
const APPS = [
  { prefix: "/", name: "Pulse", dir: ROOT, dist: "dist" },
  { prefix: "/arise/", name: "Arise", dir: resolve(ROOT, "..", "arise"), dist: "dist" },
];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

function run(args, cwd) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(NPM, args, { cwd, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${NPM} ${args.join(" ")} exited with code ${code} in ${cwd}`));
    });
  });
}

/** Does this app have a project to build at all? */
function hasProject(dir) {
  try {
    stat(join(dir, "package.json"));
    return true;
  } catch {
    return false;
  }
}

async function buildApps() {
  for (const app of APPS) {
    if (!hasProject(app.dir)) {
      console.log(`[shell] ${app.name}: not present at ${app.dir} — skipped.`);
      continue;
    }
    console.log(`[shell] building ${app.name}…`);
    await run(["run", "build"], app.dir);
  }
}

/**
 * Resolve a path (with or without a leading slash) to a file under `root`,
 * or null. The root itself serves its `index.html`.
 *
 * Defence in depth: the path is decoded and normalised, then confirmed to sit
 * inside the root it came from. A static server must never escape its root.
 */
async function resolveFile(root, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }

  // Strip every leading slash so a doubled "/" cannot climb out of the root.
  const rel = decoded.replace(/^\/+/, "");
  const target = resolve(root, normalize(rel));
  if (target !== root && !target.startsWith(root + "/") && !target.startsWith(root + "\\")) {
    return null;
  }

  for (const candidate of [target, join(target, "index.html")]) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // Not a file; try the next candidate.
    }
  }
  return null;
}

function createShellServer() {
  return createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${HOST}:${PORT}`);
    // Longest prefix first, so `/arise/` wins over `/`.
    const app = [...APPS].sort((a, b) => b.prefix.length - a.prefix.length)
      .find((candidate) => url.pathname === candidate.prefix || url.pathname.startsWith(candidate.prefix));

    if (!app) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not served by the Pulse ecosystem shell.");
      return;
    }

    const root = resolve(app.dir, app.dist);
    const rest = app.prefix === "/" ? url.pathname : url.pathname.slice(app.prefix.length);
    const file = await resolveFile(root, rest);

    if (!file) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end(`Not found in the ${app.name} build.`);
      return;
    }

    response.writeHead(200, {
      "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
      // Apps are versioned by their own build hashes; the shell serves whatever
      // is on disk, so a stale cache entry would hide a rebuilt bundle.
      "cache-control": "no-cache",
    });
    createReadStream(file).pipe(response);
  });
}

async function main() {
  const noBuild = process.argv.includes("--no-build");
  const missing = APPS.filter((app) => !hasProject(app.dir));

  if (!noBuild) {
    await buildApps();
  } else {
    for (const app of APPS) {
      if (!hasProject(app.dir)) continue;
      const built = await resolveFile(resolve(app.dir, app.dist), "/index.html");
      if (!built) console.log(`[shell] ${app.name}: no build found — run without --no-build.`);
    }
  }

  createShellServer().listen(PORT, HOST, () => {
    console.log(`[shell] serving every app from one origin:`);
    for (const app of APPS) {
      console.log(`  http://${HOST}:${PORT}${app.prefix}  ${app.name}`);
    }
    if (missing.length) {
      console.log(`[shell] not present locally: ${missing.map((app) => app.name).join(", ")}`);
    }
    console.log(`[shell] Ctrl+C to stop.`);
  });
}

main().catch((error) => {
  console.error(`[shell] ${error.message}`);
  process.exit(1);
});
