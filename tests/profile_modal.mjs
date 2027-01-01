#!/usr/bin/env node
/**
 * Accessibility / modal behaviour regression for the desktop profile drawer.
 *
 * Serves the built desktop bundle (apps/desktop/dist) with mocked Tauri IPC, drives
 * headless Chrome/Edge over CDP, and checks that the profile drawer is a real modal:
 * dialog semantics, focus trap, Esc/scrim/close-button dismissal with focus restore,
 * inert background (pointer + keyboard shortcuts), and full inert cleanup.
 *
 *   npx pnpm@9.15.9 --filter @elodev/desktop build
 *   node tests/profile_modal.mjs
 *
 * Optional environment override: CHROME_PATH=/path/to/chrome-or-edge
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = resolve(process.env.ELODEV_DESKTOP_DIST ?? join(ROOT, "apps/desktop/dist"));
const PACK_046 = join(ROOT, "packs/b2/elo_046.json");
const WIN = process.platform === "win32";
const VIEWPORT = { width: 1280, height: 800 };

const children = [];
const servers = [];
let profileDir = null;

function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (WIN) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

function cleanup() {
  for (const s of servers.splice(0)) {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
  for (const c of children.splice(0)) killTree(c);
  if (profileDir) {
    try {
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* Windows can hold a lock briefly after taskkill */
    }
    profileDir = null;
  }
}

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    cleanup();
    process.exit(130);
  });
}
process.on("exit", cleanup);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function startStaticServer(root) {
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === "/") pathname = "/index.html";
      const file = normalize(join(root, pathname));
      if (!file.startsWith(root + sep) && file !== root) {
        res.writeHead(403).end("forbidden");
        return;
      }
      if (!existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, {
        "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
        "cache-control": "no-store",
      });
      res.end(readFileSync(file));
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
  return new Promise((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => res(server));
  });
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createTcpServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

function findBrowser() {
  const explicit = process.env.CHROME_PATH ?? process.env.BROWSER_PATH;
  const candidates = [
    explicit,
    ...(WIN
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          join(process.env.LOCALAPPDATA ?? "", "Google/Chrome/Application/chrome.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
            "/snap/bin/chromium",
          ]),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(
    `No Chrome/Edge executable found. Install one or set CHROME_PATH. Checked: ${candidates.join(", ")}`,
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 15000, interval = 50, label = "condition" } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${String(last)}` : ""}`);
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message ?? "CDP error"} (${JSON.stringify(msg.error)})`));
        else res(msg.result);
      }
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error("CDP socket closed"));
      this.pending.clear();
    });
  }
  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("Timed out opening CDP WebSocket")), 10000);
      this.ws.addEventListener(
        "open",
        () => {
          clearTimeout(t);
          res();
        },
        { once: true },
      );
      this.ws.addEventListener(
        "error",
        (e) => {
          clearTimeout(t);
          rej(new Error(`CDP WebSocket error: ${e.message ?? e.type ?? "unknown"}`));
        },
        { once: true },
      );
    });
  }
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("CDP socket closed"));
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, awaitPromise = true) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`Page exception: ${d.exception?.description ?? d.text ?? "unknown"}`);
    }
    return r.result?.value;
  }
  close() {
    if (!this.closed) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/** Mirrors the small subset of @tauri-apps/api internals the desktop bundle touches. */
function makeMockScript(config) {
  return `(() => {
  const CONFIG = ${JSON.stringify(config)};
  window.__IPC_CALLS__ = [];
  const callbacks = new Map();
  let nextId = 1;
  const transformCallback = (cb, once = false) => {
    const id = nextId++;
    callbacks.set(id, once ? (data) => { callbacks.delete(id); cb && cb(data); } : cb);
    return id;
  };
  const unregisterCallback = (id) => { callbacks.delete(id); };
  const runCallback = (id, data) => { const cb = callbacks.get(id); if (cb) cb(data); };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (event, id) => { unregisterCallback(id); },
  };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { windowLabel: "main", label: "main" },
    },
    transformCallback,
    unregisterCallback,
    runCallback,
    callbacks,
    invoke: async (cmd, args = {}) => {
      window.__IPC_CALLS__.push(cmd);
      switch (cmd) {
        case "plugin:event|listen": return args.handler;
        case "plugin:event|unlisten":
        case "plugin:event|emit":
        case "plugin:window|set_theme":
        case "plugin:opener|open_url":
        case "plugin:process|restart": return null;
        case "plugin:window|theme": return CONFIG.prefs.theme;
        case "cmd_get_profile": return CONFIG.profile;
        case "cmd_get_skill_tree": return [];
        case "cmd_get_preferences": return CONFIG.prefs;
        case "cmd_set_preferences": return args.prefs ?? CONFIG.prefs;
        case "cmd_next_problem": return CONFIG.nextProblem;
        case "cmd_load_draft": return CONFIG.draft ?? null;
        case "cmd_save_draft":
        case "cmd_check_update": return null;
        case "cmd_run_code":
          return {
            problemId: CONFIG.nextProblem.problem.id,
            passed: false,
            passedCount: 0,
            totalCount: 0,
            tests: [],
            stdout: "",
            stderr: "",
            hints: [],
            durationMs: 1,
            timedOut: false,
            error: null,
          };
        case "cmd_submit_rating": return CONFIG.profile.rating;
        case "cmd_get_reference_solution":
          return { problemId: CONFIG.nextProblem.problem.id, referenceSolution: CONFIG.referenceSolution };
        default: throw new Error("Unmocked IPC command: " + cmd);
      }
    },
  };
})();`;
}

function baseConfig(problem, referenceSolution) {
  const rating = {
    elo: 1200,
    displayElo: "1200",
    title: "Novice",
    provisional: false,
    provisionalSolvesLeft: 0,
    placementElo: 1200,
    peakElo: 1200,
    totalSolves: 3,
  };
  return {
    prefs: {
      theme: "dark",
      layoutPreset: "side-by-side",
      splitPercent: 40,
      fimGhostText: false,
      launchToEditor: true,
      fontSize: 14,
      tabWidth: 4,
      wordWrap: false,
      lineNumbers: true,
      autocompleteEnabled: false,
    },
    profile: {
      rating,
      totalSolves: 3,
      unsyncedSolves: 0,
      masteredSkills: 0,
      practicedSkills: 0,
      solvesByMode: { build: 1, debug: 1, extend: 1 },
      streakDays: 0,
      badges: [],
      claimedHandle: null,
      activePackVersion: "1.0.1",
    },
    nextProblem: {
      problem: { ...problem },
      reason: "adaptive",
      skillId: null,
      skipAttempt: false,
    },
    draft: referenceSolution,
    referenceSolution,
  };
}

async function pressKey(cdp, { key, code, vk, modifiers = 0, type = "rawKeyDown", text }) {
  await cdp.send("Input.dispatchKeyEvent", {
    type,
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
    ...(text !== undefined ? { text } : {}),
  });
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  });
}

async function clickPoint(cdp, x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function centerOf(cdp, selector) {
  return cdp.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  })()`);
}

async function clickSelector(cdp, selector) {
  const pt = await centerOf(cdp, selector);
  if (!pt) throw new Error(`No element for selector ${selector}`);
  await clickPoint(cdp, pt.x, pt.y);
}

async function waitForApp(cdp) {
  await waitFor(
    async () =>
      cdp.eval(`(() => {
        return document.readyState === "complete" &&
          !!document.querySelector(".cw") &&
          !!document.querySelector(".cm-content") &&
          !!document.querySelector(".eh__chip") &&
          !!document.querySelector(".pd");
      })()`),
    { timeout: 20000, label: "desktop app to mount and load a problem" },
  );
  await cdp.eval(`(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return true;
  })()`);
}

async function isOpen(cdp) {
  return cdp.eval(`(() => {
    const pd = document.querySelector(".pd");
    return !!pd && pd.classList.contains("pd--open") && pd.getAttribute("aria-hidden") !== "true";
  })()`);
}

async function waitOpen(cdp, expected) {
  await waitFor(
    async () => (await isOpen(cdp)) === expected,
    { timeout: 5000, label: `drawer to be ${expected ? "open" : "closed"}` },
  );
  // Let the 240ms slide transition, effect cleanup and focus restore settle.
  await sleep(320);
}

async function openDrawer(cdp) {
  await cdp.eval(`(() => {
    const chip = document.querySelector(".eh__chip");
    if (!chip) return false;
    chip.focus();
    return document.activeElement === chip;
  })()`);
  await clickSelector(cdp, ".eh__chip");
  await waitOpen(cdp, true);
}

async function drawerState(cdp) {
  return cdp.eval(`(() => {
    const pd = document.querySelector(".pd");
    const scrim = document.querySelector(".pd__scrim");
    const active = document.activeElement;
    const heading = pd && pd.getAttribute("aria-labelledby")
      ? document.getElementById(pd.getAttribute("aria-labelledby"))
      : null;
    const focusables = pd ? [...pd.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter((el) => !el.hasAttribute("hidden") && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden") : [];
    return {
      exists: !!pd,
      open: !!pd && pd.classList.contains("pd--open") && pd.getAttribute("aria-hidden") !== "true",
      role: pd?.getAttribute("role") ?? null,
      ariaModal: pd?.getAttribute("aria-modal") ?? null,
      ariaLabelledBy: pd?.getAttribute("aria-labelledby") ?? null,
      ariaHidden: pd?.getAttribute("aria-hidden") ?? null,
      inertAttr: pd?.hasAttribute("inert") ?? null,
      pdInert: pd?.inert ?? null,
      headingText: heading?.textContent ?? null,
      headingInside: !!pd && !!heading && pd.contains(heading),
      activeInside: !!pd && !!active && pd.contains(active),
      activeTag: active?.tagName ?? null,
      activeClass: active?.className ?? null,
      focusableCount: focusables.length,
      focusableIndex: focusables.indexOf(active),
      scrimExists: !!scrim,
      scrimOpen: !!scrim && scrim.classList.contains("pd__scrim--open"),
      scrimInert: scrim?.inert ?? null,
      scrimVisibility: scrim ? getComputedStyle(scrim).visibility : null,
      appTopInert: document.querySelector(".app-top")?.inert ?? null,
      appPaneInert: document.querySelector(".app-pane")?.inert ?? null,
      appTopHasInert: !!document.querySelector(".app-top")?.hasAttribute("inert"),
      appPaneHasInert: !!document.querySelector(".app-pane")?.hasAttribute("inert"),
      editorHasInertAncestor: !!document.querySelector(".cm-content")?.closest("[inert]"),
      backgroundInertCount: document.querySelectorAll(".app-top[inert], .app-pane[inert]").length,
    };
  })()`);
}

async function main() {
  if (!existsSync(join(DIST, "index.html"))) {
    throw new Error(
      `Desktop bundle not found at ${DIST}. Build it first: npx pnpm@9.15.9 --filter @elodev/desktop build`,
    );
  }
  const chrome = findBrowser();
  const raw046 = JSON.parse(readFileSync(PACK_046, "utf8"));
  const problem = {
    id: raw046.id,
    slug: raw046.slug,
    title: raw046.title,
    elo: raw046.elo,
    mode: raw046.mode,
    estimatedMinutes: raw046.estimated_minutes,
    skills: raw046.skills,
    promptMd: raw046.prompt_md,
    starterCode: raw046.starter_code,
    testsPy: raw046.tests_py,
    hints: raw046.hints,
  };
  const config = baseConfig(problem, raw046.reference_solution);

  const server = await startStaticServer(DIST);
  servers.push(server);
  const port = server.address().port;

  profileDir = mkdtempSync(join(tmpdir(), "elodev-profile-modal-chrome-"));
  const debugPort = await freePort();
  const browser = spawn(
    chrome,
    [
      "--headless=new",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-sync",
      "--disable-gpu",
      "--force-device-scale-factor=1",
      `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"], detached: !WIN },
  );
  children.push(browser);
  let stderr = "";
  browser.stderr.on("data", (d) => {
    stderr += String(d);
  });
  browser.stdout.on("data", () => {});
  browser.on("exit", (code, signal) => {
    if (code !== null && code !== 0) stderr += `\n[browser exited ${code} ${signal ?? ""}]`;
  });

  let cdp = null;
  try {
    const target = await waitFor(
      async () => {
        if (browser.exitCode !== null) {
          throw new Error(`Browser exited early with code ${browser.exitCode}. stderr:\n${stderr.slice(-2000)}`);
        }
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (!res.ok) return null;
        const list = await res.json();
        return list.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? null;
      },
      { timeout: 20000, interval: 150, label: "Chrome DevTools endpoint" },
    ).catch((e) => {
      throw new Error(`${e.message}\nBrowser: ${chrome}\nstderr (tail):\n${stderr.slice(-2000)}`);
    });

    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: VIEWPORT.width,
      height: VIEWPORT.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: makeMockScript(config),
    });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/?case=profile-modal` });
    await waitForApp(cdp);

    const failures = [];
    const checks = [];
    const check = (name, ok, detail = "") => {
      checks.push({ name, ok });
      if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    };

    // Spy on clicks that would reach the editor/header behind the dialog.
    await cdp.eval(`(() => {
      window.__BEHIND_CLICKS__ = { brand: 0, link: 0, editor: 0 };
      const hit = (key) => (e) => { window.__BEHIND_CLICKS__[key]++; };
      document.querySelector(".app-brand")?.addEventListener("click", hit("brand"), true);
      document.querySelector(".app-link")?.addEventListener("click", hit("link"), true);
      document.querySelector(".cm-content")?.addEventListener("click", hit("editor"), true);
      return true;
    })()`);

    // Control checks: shortcuts do work when the drawer is closed, and our IPC log sees them.
    await cdp.eval(`(() => { window.__IPC_CALLS__.length = 0; const el = document.querySelector(".cm-content"); el?.focus(); return true; })()`);
    await pressKey(cdp, { key: "b", code: "KeyB", vk: 66, modifiers: 2 });
    await waitFor(
      async () => cdp.eval(`window.__IPC_CALLS__.includes("cmd_set_preferences")`),
      { timeout: 3000, label: "Ctrl+B to save preferences when closed" },
    );
    await pressKey(cdp, { key: "b", code: "KeyB", vk: 66, modifiers: 2 });
    await sleep(80);
    await cdp.eval(`(() => { window.__IPC_CALLS__.length = 0; return true; })()`);
    await pressKey(cdp, { key: "Enter", code: "Enter", vk: 13, modifiers: 2 });
    await waitFor(
      async () => cdp.eval(`window.__IPC_CALLS__.includes("cmd_run_code")`),
      { timeout: 5000, label: "Ctrl+Enter to run code when closed" },
    );
    await pressKey(cdp, { key: "h", code: "KeyH", vk: 72, modifiers: 1 });
    await sleep(80);
    const hintsControl = await cdp.eval(
      `document.querySelector('.hd__link[aria-keyshortcuts="Alt+H"]')?.getAttribute("aria-expanded")`,
    );
    check("control: Alt+H opens hints when drawer is closed", hintsControl === "true", `aria-expanded=${hintsControl}`);
    await pressKey(cdp, { key: "h", code: "KeyH", vk: 72, modifiers: 1 });
    await sleep(80);

    // --- Open the dialog and check semantics / initial focus / inert background.
    const closedBefore = await drawerState(cdp);
    check(
      "closed drawer has no aria-modal=true marker (so global Ctrl+T is not blocked)",
      await cdp.eval(`document.querySelector('[aria-modal="true"]') === null`),
      `aria-modal=${closedBefore.ariaModal}`,
    );
    check("closed drawer is inert and hidden", closedBefore.pdInert === true && closedBefore.ariaHidden === "true");

    await openDrawer(cdp);
    const open = await drawerState(cdp);
    check("drawer has role=dialog", open.role === "dialog", `role=${open.role}`);
    check("drawer has aria-modal=true", open.ariaModal === "true", `aria-modal=${open.ariaModal}`);
    check(
      "aria-labelledby resolves to the Profile heading inside the dialog",
      !!open.ariaLabelledBy && open.headingText === "Profile" && open.headingInside,
      `labelledby=${open.ariaLabelledBy} heading=${JSON.stringify(open.headingText)} inside=${open.headingInside}`,
    );
    check(
      "initial focus lands inside the drawer",
      open.activeInside === true && open.activeTag === "BUTTON",
      `active=${open.activeTag}.${open.activeClass} inside=${open.activeInside}`,
    );
    check(
      "background is inert while drawer is open (header, editor and pane)",
      open.appTopInert === true && open.appPaneInert === true && open.editorHasInertAncestor === true,
      `appTop=${open.appTopInert} appPane=${open.appPaneInert} editorInertAncestor=${open.editorHasInertAncestor}`,
    );
    check(
      "dialog and scrim stay interactive (not inert) while open",
      open.pdInert === false && open.scrimInert === false,
      `pd=${open.pdInert} scrim=${open.scrimInert}`,
    );

    // Background focus attempts are refused while inert.
    const focusBlocked = await cdp.eval(`(() => {
      const brand = document.querySelector(".app-brand");
      brand.focus();
      const pd = document.querySelector(".pd");
      return { activeIsBrand: document.activeElement === brand, activeInside: !!pd && pd.contains(document.activeElement) };
    })()`);
    check(
      "programmatic focus cannot move to the inert background",
      focusBlocked.activeIsBrand === false && focusBlocked.activeInside === true,
      JSON.stringify(focusBlocked),
    );

    // Pointer hit-testing: outside points resolve to the scrim, not editor/header.
    const hit = await cdp.eval(`(() => {
      const brand = document.querySelector(".app-brand").getBoundingClientRect();
      const editor = document.querySelector(".cm-content").getBoundingClientRect();
      const at = (x, y) => {
        const el = document.elementFromPoint(x, y);
        return el ? el.className || el.tagName : null;
      };
      return {
        brand: at(brand.left + brand.width / 2, brand.top + brand.height / 2),
        editor: at(editor.left + Math.min(60, editor.width / 2), editor.top + Math.min(60, editor.height / 2)),
      };
    })()`);
    check(
      "pointer hit-testing outside the drawer hits the scrim, not header/editor",
      String(hit.brand).includes("pd__scrim") && String(hit.editor).includes("pd__scrim"),
      JSON.stringify(hit),
    );

    // --- Focus trap with Tab / Shift+Tab.
    const nFocus = open.focusableCount;
    check("drawer exposes focusable controls with zero badges", nFocus >= 2, `focusableCount=${nFocus}`);
    // Make sure initial focus is first (close button) or index it from current.
    const startIndex = open.focusableIndex >= 0 ? open.focusableIndex : 0;
    let currentIndex = startIndex;
    let trapOk = true;
    let trapDetail = "";
    for (let step = 0; step < nFocus * 2 + 1; step++) {
      await pressKey(cdp, { key: "Tab", code: "Tab", vk: 9 });
      await sleep(30);
      const st = await drawerState(cdp);
      const expected = (currentIndex + 1) % nFocus;
      if (!st.activeInside || st.focusableIndex !== expected) {
        trapOk = false;
        trapDetail = `Tab step ${step}: activeInside=${st.activeInside} index=${st.focusableIndex}, expected ${expected} (count=${nFocus})`;
        break;
      }
      currentIndex = expected;
    }
    check("Tab cycles focus inside the drawer and wraps last→first", trapOk, trapDetail);

    trapOk = true;
    trapDetail = "";
    for (let step = 0; step < nFocus * 2 + 1; step++) {
      await pressKey(cdp, { key: "Tab", code: "Tab", vk: 9, modifiers: 8 });
      await sleep(30);
      const st = await drawerState(cdp);
      const expected = (currentIndex - 1 + nFocus) % nFocus;
      if (!st.activeInside || st.focusableIndex !== expected) {
        trapOk = false;
        trapDetail = `Shift+Tab step ${step}: activeInside=${st.activeInside} index=${st.focusableIndex}, expected ${expected} (count=${nFocus})`;
        break;
      }
      currentIndex = expected;
    }
    check("Shift+Tab cycles focus inside the drawer and wraps first→last", trapOk, trapDetail);

    // --- Keyboard shortcuts behind the open drawer must not fire.
    await cdp.eval(`(() => { window.__IPC_CALLS__.length = 0; return true; })()`);
    const beforeShortcut = await drawerState(cdp);
    await pressKey(cdp, { key: "Enter", code: "Enter", vk: 13, modifiers: 2 });
    await pressKey(cdp, { key: "h", code: "KeyH", vk: 72, modifiers: 1 });
    await pressKey(cdp, { key: "b", code: "KeyB", vk: 66, modifiers: 2 });
    await pressKey(cdp, { key: "t", code: "KeyT", vk: 84, modifiers: 2 });
    await sleep(150);
    const calls = await cdp.eval(`[...window.__IPC_CALLS__]`);
    const afterShortcut = await drawerState(cdp);
    const hintsWhileOpen = await cdp.eval(
      `document.querySelector('.hd__link[aria-keyshortcuts="Alt+H"]')?.getAttribute("aria-expanded")`,
    );
    check(
      "Ctrl+Enter / Alt+H / Ctrl+B / Ctrl+T do not trigger commands behind the open drawer",
      !calls.includes("cmd_run_code") &&
        !calls.includes("cmd_set_preferences") &&
        hintsWhileOpen === "false",
      `calls=${JSON.stringify(calls)} hints=${hintsWhileOpen}`,
    );
    check(
      "shortcuts keep focus inside the drawer",
      afterShortcut.activeInside === true && afterShortcut.open === true && beforeShortcut.open === true,
      `activeInside=${afterShortcut.activeInside}`,
    );

    // --- Escape closes and restores focus + background inert.
    await pressKey(cdp, { key: "Escape", code: "Escape", vk: 27 });
    await waitOpen(cdp, false);
    const afterEsc = await drawerState(cdp);
    const focusAfterEsc = await cdp.eval(`document.activeElement === document.querySelector(".eh__chip")`);
    check("Escape closes the drawer", afterEsc.open === false, `ariaHidden=${afterEsc.ariaHidden}`);
    check(
      "Escape restores focus to the Elo chip",
      focusAfterEsc === true,
      `active=${afterEsc.activeTag}.${afterEsc.activeClass}`,
    );
    check(
      "closing removes inert from the background (header, pane, editor)",
      afterEsc.appTopInert === false &&
        afterEsc.appPaneInert === false &&
        afterEsc.editorHasInertAncestor === false,
      `appTop=${afterEsc.appTopInert} appPane=${afterEsc.appPaneInert} editorInertAncestor=${afterEsc.editorHasInertAncestor}`,
    );
    check(
      "scrim is hidden when the drawer is closed",
      afterEsc.scrimOpen === false && afterEsc.scrimVisibility === "hidden",
      `open=${afterEsc.scrimOpen} visibility=${afterEsc.scrimVisibility}`,
    );
    check(
      "closed drawer has no aria-modal=true marker",
      await cdp.eval(`document.querySelector('[aria-modal="true"]') === null`),
    );

    // --- Outside click on the header area closes via scrim and cannot reach header button.
    await openDrawer(cdp);
    await cdp.eval(`(() => { window.__BEHIND_CLICKS__ = { brand: 0, link: 0, editor: 0 }; return true; })()`);
    const brandPt = await centerOf(cdp, ".app-brand");
    await clickPoint(cdp, brandPt.x, brandPt.y);
    await waitOpen(cdp, false);
    await sleep(80);
    const afterBrandClick = await drawerState(cdp);
    const brandClicks = await cdp.eval(`window.__BEHIND_CLICKS__.brand`);
    const focusAfterBrandClick = await cdp.eval(`document.activeElement === document.querySelector(".eh__chip")`);
    check("clicking outside (scrim) closes the drawer", afterBrandClick.open === false);
    check("outside click does not reach the header button behind the drawer", brandClicks === 0, `clicks=${brandClicks}`);
    check("scrim close restores focus to the Elo chip", focusAfterBrandClick === true);
    check(
      "scrim close removes inert from background",
      afterBrandClick.appTopInert === false && afterBrandClick.appPaneInert === false,
      `appTop=${afterBrandClick.appTopInert} appPane=${afterBrandClick.appPaneInert}`,
    );

    // --- Outside click on the editor area closes via scrim and cannot reach editor.
    await openDrawer(cdp);
    await cdp.eval(`(() => { window.__BEHIND_CLICKS__ = { brand: 0, link: 0, editor: 0 }; return true; })()`);
    const editorPt = await cdp.eval(`(() => {
      const r = document.querySelector(".cw__editor").getBoundingClientRect();
      return { x: r.left + Math.min(40, r.width / 4), y: r.top + Math.min(80, r.height / 4) };
    })()`);
    const editorHit = await cdp.eval(
      `(() => { const el = document.elementFromPoint(${editorPt.x}, ${editorPt.y}); return el ? el.className || el.tagName : null; })()`,
    );
    check(
      "editor click point is covered by the scrim",
      String(editorHit).includes("pd__scrim"),
      `hit=${editorHit}`,
    );
    await clickPoint(cdp, editorPt.x, editorPt.y);
    await waitOpen(cdp, false);
    await sleep(80);
    const editorClicks = await cdp.eval(`window.__BEHIND_CLICKS__.editor`);
    const focusAfterEditorClick = await cdp.eval(`document.activeElement === document.querySelector(".eh__chip")`);
    check("editor-area outside click closes the drawer via scrim", editorClicks === 0, `clicks=${editorClicks}`);
    check(
      "clicking over the editor does not reach CodeMirror behind the drawer",
      editorClicks === 0 && focusAfterEditorClick === true,
      `clicks=${editorClicks} focusChip=${focusAfterEditorClick}`,
    );

    // --- Close button also restores focus and inert state.
    await openDrawer(cdp);
    await clickSelector(cdp, ".pd__close");
    await waitOpen(cdp, false);
    await sleep(80);
    const afterCloseBtn = await drawerState(cdp);
    const focusAfterCloseBtn = await cdp.eval(`document.activeElement === document.querySelector(".eh__chip")`);
    check("close button closes the drawer", afterCloseBtn.open === false);
    check("close button restores focus to the Elo chip", focusAfterCloseBtn === true);
    check(
      "close button removes inert from background",
      afterCloseBtn.appTopInert === false && afterCloseBtn.appPaneInert === false,
      `appTop=${afterCloseBtn.appTopInert} appPane=${afterCloseBtn.appPaneInert}`,
    );

    // --- Keyboard activation inside the dialog still works (the key blocker must not eat Enter).
    await openDrawer(cdp);
    await pressKey(cdp, { key: "Enter", code: "Enter", vk: 13, type: "keyDown", text: "\r" });
    await waitOpen(cdp, false);
    await sleep(80);
    const afterEnter = await drawerState(cdp);
    const focusAfterEnter = await cdp.eval(`document.activeElement === document.querySelector(".eh__chip")`);
    check(
      "Enter activates the focused close button inside the dialog",
      afterEnter.open === false && focusAfterEnter === true && afterEnter.appTopInert === false,
      `open=${afterEnter.open} focusChip=${focusAfterEnter} appTopInert=${afterEnter.appTopInert}`,
    );

    // --- Opening with zero focusable items still traps focus on the dialog itself.
    await openDrawer(cdp);
    await cdp.eval(`(() => {
      window.__PD_HIDDEN__ = [...document.querySelectorAll('.pd a[href], .pd button, .pd [tabindex="0"]')].map((el) => [el, el.style.display]);
      for (const [el] of window.__PD_HIDDEN__) el.style.display = "none";
      return true;
    })()`);
    await pressKey(cdp, { key: "Tab", code: "Tab", vk: 9 });
    await sleep(50);
    const zeroFocus = await cdp.eval(`(() => {
      const pd = document.querySelector(".pd");
      return { activeIsDialog: document.activeElement === pd, activeInside: !!pd && pd.contains(document.activeElement) };
    })()`);
    check(
      "zero focusable items: Tab keeps focus on the dialog itself",
      zeroFocus.activeIsDialog === true && zeroFocus.activeInside === true,
      JSON.stringify(zeroFocus),
    );
    await cdp.eval(`(() => { for (const [el, d] of window.__PD_HIDDEN__) el.style.display = d; return true; })()`);
    await pressKey(cdp, { key: "Escape", code: "Escape", vk: 27 });
    await waitOpen(cdp, false);
    await sleep(80);
    const finalState = await drawerState(cdp);
    const focusFinal = await cdp.eval(`document.activeElement === document.querySelector(".eh__chip")`);
    check(
      "final close leaves no background inert behind",
      finalState.backgroundInertCount === 0 &&
        finalState.appTopHasInert === false &&
        finalState.appPaneHasInert === false &&
        finalState.pdInert === true,
      `backgroundInertCount=${finalState.backgroundInertCount} pd=${finalState.pdInert}`,
    );
    check("final close restores focus to the Elo chip", focusFinal === true);

    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {});

    if (failures.length > 0) {
      console.error(`\nProfile modal regression: ${failures.length} failure(s) across ${checks.length} checks:`);
      for (const f of failures) console.error(`  FAIL  ${f}`);
      process.exitCode = 1;
    } else {
      console.log(`Profile modal regression: PASS (${checks.length} checks)`);
    }
  } finally {
    if (cdp) {
      await cdp.send("Browser.close").catch(() => {});
      cdp.close();
    }
    await sleep(150);
    if (browser.exitCode === null) killTree(browser);
    server.close();
    cleanup();
  }
}

main().catch((err) => {
  console.error(`Profile modal harness could not run: ${err?.stack ?? String(err)}`);
  cleanup();
  process.exit(1);
});
