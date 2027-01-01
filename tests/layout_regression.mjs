#!/usr/bin/env node
/**
 * Low-cost layout regression harness for the desktop workspace.
 *
 * Serves the built desktop bundle (apps/desktop/dist) with mocked Tauri IPC, drives
 * headless Chrome/Edge over CDP, and asserts that long unbreakable lines in CodeMirror
 * and long code blocks in a problem prompt never blow out the app chrome.
 *
 *   npx pnpm@9.15.9 --filter @elodev/desktop build
 *   node tests/layout_regression.mjs
 *
 * Optional environment override: CHROME_PATH=/path/to/chrome-or-edge
 *
 * Needs no Docker, network, Rust, or Tauri runtime. Exits non-zero on any failure and
 * always tears down its static server, browser process tree and temporary profile.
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
const VIEWPORTS = [
  { width: 1024, height: 680 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
];
const LONG_LINE = "x".repeat(300);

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
          return { passed: false, results: [], error: null, durationMs: 1 };
        case "cmd_submit_rating": return CONFIG.profile.rating;
        case "cmd_get_reference_solution":
          return { problemId: CONFIG.nextProblem.problem.id, referenceSolution: CONFIG.referenceSolution };
        default: throw new Error("Unmocked IPC command: " + cmd);
      }
    },
  };
})();`;
}

function baseConfig(problem, promptMd, draft, referenceSolution) {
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
      problem: {
        ...problem,
        promptMd,
      },
      reason: "adaptive",
      skillId: null,
      skipAttempt: false,
    },
    draft,
    referenceSolution,
  };
}

async function pressKey(cdp, { key, code, vk, modifiers = 0 }) {
  await cdp.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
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

async function waitForApp(cdp) {
  await waitFor(
    async () =>
      cdp.eval(`(() => {
        const ready = document.readyState === "complete";
        const hasCw = !!document.querySelector(".cw");
        const hasEditor = !!document.querySelector(".cm-content");
        const hasPrompt = !!document.querySelector(".cw__prompt");
        const hasAction = !!document.querySelector(".ab__main");
        const hasElo = !!document.querySelector(".eh__chip");
        return ready && hasCw && hasEditor && hasPrompt && hasAction && hasElo;
      })()`),
    { timeout: 20000, label: "desktop app to mount and load a problem" },
  );
  await cdp.eval(`(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return true;
  })()`);
}

async function loadScenario(cdp, config, port, tag, scriptState) {
  if (scriptState.id) {
    await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: scriptState.id }).catch(() => {});
    scriptState.id = null;
  }
  const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: makeMockScript(config),
  });
  scriptState.id = identifier;
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/?case=${encodeURIComponent(tag)}` });
  await waitForApp(cdp);
}

async function measureLayout(cdp) {
  return cdp.eval(
    `(() => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const rect = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const allRects = (sel) => [...document.querySelectorAll(sel)].map((el) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height,
          clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
          inPre: !!el.closest("pre"),
        };
      });
      const scroller = document.querySelector(".cm-scroller");
      const scrollerStyle = scroller ? getComputedStyle(scroller) : null;
      const prompt = document.querySelector(".cw__prompt");
      const promptStyle = prompt ? getComputedStyle(prompt) : null;
      const problemPanel = document.querySelector(".cw__problem");
      const mainBtn = document.querySelector(".ab__main");
      return {
        vw,
        vh,
        app: rect(".app"),
        appTop: rect(".app-top"),
        cw: rect(".cw"),
        eloChip: rect(".eh__chip"),
        mainBtn: rect(".ab__main"),
        mainBtnText: mainBtn ? mainBtn.textContent.trim() : null,
        ab: rect(".ab"),
        editor: rect(".cw__editor"),
        editorWrap: rect(".cm-editor"),
        cmContent: rect(".cm-content"),
        scroller: scroller
          ? {
              clientWidth: scroller.clientWidth,
              scrollWidth: scroller.scrollWidth,
              overflowX: scrollerStyle.overflowX,
              rect: rect(".cm-scroller"),
            }
          : null,
        prompt: prompt
          ? {
              rect: rect(".cw__prompt"),
              clientWidth: prompt.clientWidth,
              scrollWidth: prompt.scrollWidth,
              overflowWrap: promptStyle.overflowWrap,
            }
          : null,
        problemPanel: problemPanel
          ? { clientWidth: problemPanel.clientWidth, scrollWidth: problemPanel.scrollWidth, rect: rect(".cw__problem") }
          : null,
        pres: allRects(".cw__prompt pre"),
        inlineCodes: allRects(".cw__prompt code"),
        editorText: document.querySelector(".cm-content")?.textContent ?? "",
        maxRenderedLine: Math.max(0, ...[...document.querySelectorAll(".cm-line")].map((el) => el.textContent.length)),
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
      };
    })()`,
  );
}

function inside(rect, vw, vh, epsilon = 0.75) {
  return (
    rect != null &&
    rect.left >= -epsilon &&
    rect.right <= vw + epsilon &&
    rect.top >= -epsilon &&
    rect.bottom <= vh + epsilon
  );
}

function widthFits(rect, vw, epsilon = 0.75) {
  return rect != null && rect.left >= -epsilon && rect.right <= vw + epsilon && rect.width <= vw + epsilon;
}

async function assertChromeFits(cdp, label, vp, failures) {
  const m = await measureLayout(cdp);
  const check = (name, ok, detail) => {
    if (!ok) failures.push(`${label} @ ${vp.width}x${vp.height}: ${name}${detail ? ` — ${detail}` : ""}`);
  };
  check("viewport matches emulation", m.vw === vp.width && m.vh === vp.height, `inner=${m.vw}x${m.vh}`);
  check("`.app` fits viewport width", widthFits(m.app, vp.width), JSON.stringify(m.app));
  check("`.app-top` fits viewport width", widthFits(m.appTop, vp.width), JSON.stringify(m.appTop));
  check("`.cw` fits viewport width", widthFits(m.cw, vp.width), JSON.stringify(m.cw));
  check("Elo chip fully inside viewport", inside(m.eloChip, vp.width, vp.height), JSON.stringify(m.eloChip));
  check(
    "Run/Next button fully inside viewport",
    inside(m.mainBtn, vp.width, vp.height) && /^(Run|Next)$/.test(m.mainBtnText ?? ""),
    `${JSON.stringify(m.mainBtn)} text=${JSON.stringify(m.mainBtnText)}`,
  );
  return m;
}

async function main() {
  if (!existsSync(join(DIST, "index.html"))) {
    throw new Error(
      `Desktop bundle not found at ${DIST}. Build it first: npx pnpm@9.15.9 --filter @elodev/desktop build`,
    );
  }
  const chrome = findBrowser();
  const raw046 = JSON.parse(readFileSync(PACK_046, "utf8"));
  const baseProblem = {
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
  const longCodePrompt =
    raw046.prompt_md +
    "\n\n## Long code blocks\n\n" +
    "```python\n" +
    raw046.reference_solution +
    "```\n\n" +
    "```text\n" +
    "Z".repeat(300) +
    "\n```\n\n" +
    "Inline token: `" +
    "W".repeat(180) +
    "`\n";

  const server = await startStaticServer(DIST);
  servers.push(server);
  const port = server.address().port;

  profileDir = mkdtempSync(join(tmpdir(), "elodev-layout-chrome-"));
  const debugPort = await freePort();
  const chromeArgs = [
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
    "--window-size=1440,900",
    "about:blank",
  ];
  const browser = spawn(chrome, chromeArgs, { stdio: ["ignore", "pipe", "pipe"], detached: !WIN });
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
  let scriptState = { id: null };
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

    const failures = [];
    let scenariosRun = 0;

    for (const vp of VIEWPORTS) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: false,
      });

      // Scenario A: real elo_046 reference solution plus a typed 300-char unbreakable line.
      const configA = baseConfig(baseProblem, raw046.prompt_md, raw046.reference_solution, raw046.reference_solution);
      await loadScenario(cdp, configA, port, `elo046-${vp.width}`, scriptState);
      scenariosRun++;

      const before = await measureLayout(cdp);
      if (!/(qty <= 0|subtotal \* \(1\.0 - discount_rate\))/.test(before.editorText.replace(/\u00a0/g, " "))) {
        failures.push(
          `${vp.width}x${vp.height}: elo_046 reference solution did not load into CodeMirror (text sample: ${JSON.stringify(before.editorText.slice(0, 160))})`,
        );
      }

      // Focus the editor, select all, and type the reference solution + a 300-char unbreakable line.
      await cdp.eval(`(() => { const el = document.querySelector(".cm-content"); if (!el) return false; el.focus(); return document.activeElement === el; })()`);
      await pressKey(cdp, { key: "a", code: "KeyA", vk: 65, modifiers: 2 });
      await cdp.send("Input.insertText", {
        text: `${raw046.reference_solution}\n${LONG_LINE}`,
      });
      await waitFor(
        async () =>
          cdp.eval(`(() => {
            const lines = [...document.querySelectorAll(".cm-line")];
            return lines.some((el) => el.textContent.length >= 300) && !!document.querySelector(".cm-scroller");
          })()`),
        { timeout: 10000, label: `300-char line in CodeMirror @ ${vp.width}x${vp.height}` },
      );
      await cdp.eval(`(async () => { await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return true; })()`);

      const m = await assertChromeFits(cdp, "elo_046 + 300-char CodeMirror line", vp, failures);
      if (!m.scroller || !(m.scroller.scrollWidth > m.scroller.clientWidth)) {
        failures.push(
          `${vp.width}x${vp.height}: CodeMirror horizontal scroller did not contain the long line (clientWidth=${m.scroller?.clientWidth}, scrollWidth=${m.scroller?.scrollWidth})`,
        );
      }
      if (!m.scroller || !/^(auto|scroll)$/.test(m.scroller.overflowX)) {
        failures.push(
          `${vp.width}x${vp.height}: CodeMirror scroller overflow-x is ${m.scroller?.overflowX}, expected auto/scroll`,
        );
      }
      if (!widthFits(m.editor, vp.width) || !widthFits(m.editorWrap, vp.width)) {
        failures.push(
          `${vp.width}x${vp.height}: CodeMirror editor escaped its pane (editor=${JSON.stringify(m.editor)}, wrap=${JSON.stringify(m.editorWrap)})`,
        );
      }
      if (m.maxRenderedLine < 300) {
        failures.push(`${vp.width}x${vp.height}: long line not measured (maxRenderedLine=${m.maxRenderedLine})`);
      }

      // Scenario B: a problem prompt with long fenced code blocks and a long inline code token.
      const configBLong = baseConfig(baseProblem, longCodePrompt, null, raw046.reference_solution);
      await loadScenario(cdp, configBLong, port, `long-prompt-${vp.width}`, scriptState);
      scenariosRun++;

      const mp = await assertChromeFits(cdp, "long prompt code blocks", vp, failures);
      if (mp.pres.length < 2) {
        failures.push(`${vp.width}x${vp.height}: expected >=2 prompt code blocks, got ${mp.pres.length}`);
      }
      if (mp.pres.length > 0) {
        const longPre = mp.pres.find((p) => p.scrollWidth > p.clientWidth + 1);
        if (!longPre) {
          failures.push(
            `${vp.width}x${vp.height}: long prompt code block was not horizontally scroll-contained (pres=${JSON.stringify(mp.pres.map((p) => ({ cw: p.clientWidth, sw: p.scrollWidth })))})`,
          );
        }
      }
      for (const [i, pre] of mp.pres.entries()) {
        // The prompt scrolls vertically, so only horizontal bounds are expected to fit the viewport.
        if (!widthFits(pre, vp.width)) {
          failures.push(`${vp.width}x${vp.height}: prompt pre[${i}] escapes viewport width — ${JSON.stringify(pre)}`);
        }
        if (mp.problemPanel && (pre.left < mp.problemPanel.rect.left - 1 || pre.right > mp.problemPanel.rect.right + 1)) {
          failures.push(
            `${vp.width}x${vp.height}: prompt pre[${i}] overflows problem panel (pre=${pre.left.toFixed(1)}..${pre.right.toFixed(1)}, panel=${mp.problemPanel.rect.left.toFixed(1)}..${mp.problemPanel.rect.right.toFixed(1)})`,
          );
        }
      }
      for (const [i, code] of mp.inlineCodes.entries()) {
        // Inline code inside a pre is intentionally clipped/scrollable by the pre's own horizontal scroller.
        if (!code.inPre && !widthFits(code, vp.width)) {
          failures.push(`${vp.width}x${vp.height}: prompt inline code[${i}] escapes viewport width — ${JSON.stringify(code)}`);
        }
      }
      if (mp.problemPanel && mp.problemPanel.scrollWidth > mp.problemPanel.clientWidth + 1) {
        failures.push(
          `${vp.width}x${vp.height}: problem panel has horizontal overflow (clientWidth=${mp.problemPanel.clientWidth}, scrollWidth=${mp.problemPanel.scrollWidth})`,
        );
      }
    }

    if (failures.length > 0) {
      console.error(`\nLayout regression: ${failures.length} failure(s) across ${scenariosRun} scenario runs:`);
      for (const f of failures) console.error(`  FAIL  ${f}`);
      process.exitCode = 1;
    } else {
      console.log(
        `Layout regression: PASS (${VIEWPORTS.map((v) => `${v.width}x${v.height}`).join(", ")} × ` +
          `${scenariosRun / VIEWPORTS.length} scenarios: elo_046 reference + 300-char CodeMirror line, long prompt code blocks)`,
      );
    }
  } finally {
    if (cdp) {
      await cdp.send("Browser.close").catch(() => {});
      cdp.close();
    }
    await sleep(150);
    if (browser.exitCode === null) killTree(browser);
    server.close();
    // cleanup() also handles signal/exit paths; do an explicit pass here so failures clean up promptly.
    cleanup();
  }
}

main().catch((err) => {
  console.error(`Layout regression harness could not run: ${err?.stack ?? String(err)}`);
  cleanup();
  process.exit(1);
});
