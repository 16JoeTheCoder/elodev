import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { SplitText } from "gsap/SplitText";
import { DrawSVGPlugin } from "gsap/DrawSVGPlugin";
import { useGSAP } from "@gsap/react";
import { AnimatePresence, motion } from "motion/react";
import {
  API,
  ELO_TITLE_THRESHOLDS,
  PUBLIC_ORIGIN,
  SKILL_TREE,
  deriveSkillNodes,
  type DownloadInfo,
  type RemotePackIndex,
  type SiteStats,
  type SkillNodeData,
} from "@elodev/contracts";
import { SkillTreeCanvas } from "@elodev/ui";

gsap.registerPlugin(ScrollTrigger, SplitText, DrawSVGPlugin, useGSAP);

const HeroShaderCanvas = lazy(() => import("../components/HeroShaderCanvas"));

const RELEASES_URL = "https://github.com/16JoeTheCoder/elodev/releases/latest";
const DEB_COMMAND = "sudo apt install ./Elodev_*_amd64.deb";
const CTA_SPRING = { type: "spring", stiffness: 420, damping: 30 } as const;

type Loadable<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error" };
type TargetOs = "windows" | "linux";
type BadgeStyle = "card" | "pill";

function useApi<T>(path: string): Loadable<T> {
  const [state, setState] = useState<Loadable<T>>({ status: "loading" });
  useEffect(() => {
    const ac = new AbortController();
    fetch(path, { signal: ac.signal })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        setState({ status: "ready", data: (await r.json()) as T });
      })
      .catch(() => {
        if (!ac.signal.aborted) setState({ status: "error" });
      });
    return () => ac.abort();
  }, [path]);
  return state;
}

export function detectDefaultOs(): TargetOs {
  if (typeof navigator === "undefined") return "windows";
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = (nav.userAgentData?.platform || nav.platform || "").toLowerCase();
  if (/android/i.test(nav.userAgent)) return "windows";
  if (platform.includes("linux")) return "linux";
  return "windows";
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");

  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1800);
    return () => clearTimeout(t);
  }, [state]);

  return (
    <motion.button
      type="button"
      className="lp-btn small"
      aria-live="polite"
      whileHover={{ y: -1 }}
      whileTap={{ scale: 0.98 }}
      transition={CTA_SPRING}
      onClick={() => {
        if (!navigator.clipboard) {
          setState("failed");
          return;
        }
        navigator.clipboard.writeText(text).then(
          () => setState("done"),
          () => setState("failed"),
        );
      }}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={state}
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -4 }}
          transition={{ duration: 0.14 }}
        >
          {state === "done" ? "Copied ✓" : state === "failed" ? "Copy failed" : label}
        </motion.span>
      </AnimatePresence>
    </motion.button>
  );
}

const CODE_STEPS = [
  { key: "Ctrl + Enter", status: "42ms PASS", detail: "12 / 12 local pytest assertions passed" },
  { key: "Alt + 1", status: "+35 Easy", detail: "Monotonic Elo updated · next problem staged" },
  { key: "Alt + 2", status: "FSRS Queued", detail: "Hard pass logged · review interval tightened" },
] as const;

const PIPELINE_STAGES = [
  {
    num: "01 / INPUT",
    title: "Zero-latency editor loop",
    desc: "Write, debug, or extend real Python modules with Jedi completions and instant keyboard flow.",
    metricLeft: "Ctrl + Enter",
    metricRight: "No browser tab",
  },
  {
    num: "02 / RUNTIME",
    title: "Bundled Python 3.12 worker",
    desc: "Isolated local worker runs unit suites in milliseconds with 2.5s runaway loop guards.",
    metricLeft: "<80ms median",
    metricRight: "100% offline",
  },
  {
    num: "03 / RATING",
    title: "Monotonic chess Elo engine",
    desc: "Top-5 weighted solves drive your rating from 400 Novice to 2600+ GM—failures never punish.",
    metricLeft: "Non-decreasing",
    metricRight: "Signed sync",
  },
] as const;

export default function Landing() {
  const rootRef = useRef<HTMLDivElement>(null);
  const headlineRef = useRef<HTMLHeadingElement>(null);
  const pipeSectionRef = useRef<HTMLElement>(null);
  const pipeTraceRef = useRef<SVGPathElement>(null);
  const pipeBranchRef = useRef<SVGPathElement>(null);

  const downloads = useApi<DownloadInfo>(API.downloads);
  const stats = useApi<SiteStats>(API.stats);
  const pack = useApi<RemotePackIndex>(API.packManifest);
  const remoteSkills = useApi<SkillNodeData[]>(API.skillTree);

  const [selectedOs, setSelectedOs] = useState<TargetOs>(detectDefaultOs);
  const [trustOpen, setTrustOpen] = useState(false);
  const [activeCodeStep, setActiveCodeStep] = useState(0);
  const [activePipeStep, setActivePipeStep] = useState(0);

  // Badge preview state
  const [badgeInput, setBadgeInput] = useState("");
  const [badgeHandle, setBadgeHandle] = useState("");
  const [badgeStyle, setBadgeStyle] = useState<BadgeStyle>("card");
  const [badgeFailed, setBadgeFailed] = useState(false);

  const cleanHandle = badgeInput.trim().toLowerCase().replace(/^@/, "");
  const validHandle = /^[a-z0-9_-]{3,24}$/.test(cleanHandle);

  useEffect(() => {
    setBadgeFailed(false);
    const t = setTimeout(() => setBadgeHandle(validHandle ? cleanHandle : ""), 320);
    return () => clearTimeout(t);
  }, [cleanHandle, validHandle, badgeStyle]);

  // Subtle auto-cycling Code Flow step (disabled under prefers-reduced-motion)
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const id = window.setInterval(() => {
      setActiveCodeStep((prev) => (prev + 1) % CODE_STEPS.length);
    }, 2600);
    return () => window.clearInterval(id);
  }, []);

  // GSAP + useGSAP + gsap.matchMedia:
  // 1. Wait for document.fonts.ready before SplitText masked line reveal
  // 2. Staggered crisp bento reveals (once: true)
  // 3. Desktop-only scrubbed/pinned telemetry pipeline + DrawSVG circuit trace
  useGSAP(
    () => {
      const mm = gsap.matchMedia();

      mm.add("(prefers-reduced-motion: no-preference)", () => {
        let cancelled = false;
        let split: SplitText | null = null;

        const fontsReady = document.fonts?.ready ?? Promise.resolve();
        void fontsReady.then(() => {
          if (cancelled || !headlineRef.current) return;
          split = SplitText.create(headlineRef.current, {
            type: "lines",
            mask: "lines",
          });
          gsap.from(split.lines, {
            yPercent: 108,
            opacity: 0,
            duration: 0.72,
            stagger: 0.08,
            ease: "power4.out",
            clearProps: "transform",
            onComplete: () => {
              split?.revert();
              split = null;
            },
          });
        });

        const bentoCards = gsap.utils.toArray<HTMLElement>(".lp-bento-reveal");
        if (bentoCards.length > 0) {
          gsap.set(bentoCards, { y: 20, opacity: 0 });
          ScrollTrigger.batch(bentoCards, {
            start: "top 88%",
            once: true,
            onEnter: (batch) => {
              gsap.to(batch, {
                y: 0,
                opacity: 1,
                duration: 0.52,
                stagger: 0.07,
                ease: "power3.out",
                clearProps: "transform",
              });
            },
          });
        }

        return () => {
          cancelled = true;
          split?.revert();
        };
      });

      mm.add("(min-width: 1024px) and (prefers-reduced-motion: no-preference)", () => {
        const pipeEl = pipeSectionRef.current;
        const traceEl = pipeTraceRef.current;
        const branchEl = pipeBranchRef.current;
        if (!pipeEl || !traceEl) return;

        const paths = branchEl ? [traceEl, branchEl] : [traceEl];
        gsap.set(paths, { drawSVG: "0%" });

        const tl = gsap.timeline({
          scrollTrigger: {
            trigger: pipeEl,
            start: "center center",
            end: "+=420",
            pin: true,
            pinSpacing: true,
            scrub: 0.55,
            anticipatePin: 1,
            onUpdate: (self) => {
              const idx = self.progress < 0.34 ? 0 : self.progress < 0.68 ? 1 : 2;
              setActivePipeStep(idx);
            },
          },
        });

        tl.to(traceEl, { drawSVG: "100%", ease: "none", duration: 1 }, 0);
        if (branchEl) {
          tl.to(branchEl, { drawSVG: "100%", ease: "none", duration: 0.85 }, 0.15);
        }

        return () => {
          tl.scrollTrigger?.kill();
          tl.kill();
        };
      });

      return () => {
        mm.revert();
      };
    },
    { scope: rootRef },
  );

  // Derived data with graceful offline fallbacks
  const dl = downloads.status === "ready" ? downloads.data : null;
  const st = stats.status === "ready" ? stats.data : null;
  const pk = pack.status === "ready" ? pack.data : null;

  const releaseUrl = dl?.releaseUrl ?? RELEASES_URL;
  const activeDownloadUrl =
    selectedOs === "linux" ? (dl?.deb?.url ?? releaseUrl) : (dl?.exe?.url ?? releaseUrl);
  const activeDownloadLabel =
    selectedOs === "linux" ? "Download for Linux (.deb)" : "Download for Windows (.exe)";
  const activeSha = selectedOs === "linux" ? dl?.deb?.sha256 : dl?.exe?.sha256;

  const offlineNodes = useMemo(() => deriveSkillNodes(SKILL_TREE.nodes, {}, []), []);
  const skillNodes =
    remoteSkills.status === "ready" && Array.isArray(remoteSkills.data) && remoteSkills.data.length > 0
      ? remoteSkills.data
      : offlineNodes;

  const problemCountDisplay = st?.problemCount ?? pk?.problemCount ?? 200;
  const activePackVersion = pk?.activeVersion ?? st?.activePackVersion ?? "v1.0.0";
  const ratedPlayersDisplay = st ? st.users.toLocaleString() : "Offline-ready";
  const verifiedSolvesDisplay = st ? st.verifiedSolves.toLocaleString() : "Local + Sync";

  const shownHandle = badgeHandle || "your-handle";
  const badgePath = API.badge(shownHandle, badgeStyle);
  const badgeMarkdown = `[![Elodev rating](${PUBLIC_ORIGIN}${badgePath})](${PUBLIC_ORIGIN}/u/${shownHandle})`;

  const ladderTop = ELO_TITLE_THRESHOLDS[ELO_TITLE_THRESHOLDS.length - 1]![1];

  return (
    <div ref={rootRef} className="lp-root">
      {/* HERO BAND (100svh over lazy Three.js WebGPU/TSL shader) */}
      <header className="lp-hero-band" id="download">
        <Suspense
          fallback={
            <div className="hero-shader-layer" aria-hidden="true">
              <div className="hero-css-grid" />
            </div>
          }
        >
          <HeroShaderCanvas />
        </Suspense>
        <div className="lp-hero-vignette" aria-hidden="true" />

        <div className="lp-hero-inner">
          <span className="lp-kicker">
            <span className="lp-kicker-dot" aria-hidden="true" />
            {dl?.version ? `v${dl.version}` : "v1.0.0"} · Bundled Python 3.12 · Offline-First
          </span>

          <h1 ref={headlineRef} className="lp-hero-h1">
            Python practice, rated like chess.
          </h1>

          <p className="lp-hero-sub">
            Solve curated engineering problems in a sharp native desktop IDE. Every passing test suite runs locally in
            milliseconds and moves a monotonic Elo rating that never drops.
          </p>

          {/* OS Download Switcher with Motion layoutId sliding cyan pill */}
          <div className="lp-seg" role="tablist" aria-label="Choose installer platform">
            {(
              [
                ["windows", "Windows .exe"],
                ["linux", "Linux .deb"],
              ] as const
            ).map(([osKey, osLabel]) => {
              const active = selectedOs === osKey;
              return (
                <button
                  key={osKey}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-active={active}
                  className="lp-seg-btn"
                  onClick={() => setSelectedOs(osKey)}
                >
                  {active && <motion.span layoutId="os-switch-pill" className="lp-seg-pill" transition={CTA_SPRING} />}
                  <span>{osLabel}</span>
                </button>
              );
            })}
          </div>

          <div className="lp-cta-row">
            <motion.a
              className="lp-btn primary"
              href={activeDownloadUrl}
              whileHover={{ y: -1 }}
              whileTap={{ scale: 0.985 }}
              transition={CTA_SPRING}
            >
              <span>{activeDownloadLabel}</span>
              <span className="mono" aria-hidden="true">
                →
              </span>
            </motion.a>
            <motion.a
              className="lp-btn"
              href={releaseUrl}
              whileHover={{ y: -1 }}
              whileTap={{ scale: 0.985 }}
              transition={CTA_SPRING}
            >
              File not downloading? Download manually on GitHub
            </motion.a>
          </div>

          <div className="lp-reassure">
            <span>No account required · Offline-first</span>
            <button
              type="button"
              className="lp-trust-toggle"
              aria-expanded={trustOpen}
              aria-controls="binary-trust-strip"
              onClick={() => setTrustOpen((open) => !open)}
            >
              <span>Binary Trust Strip</span>
              <span aria-hidden="true">{trustOpen ? "−" : "+"}</span>
            </button>
          </div>

          <AnimatePresence initial={false}>
            {trustOpen && (
              <motion.div
                id="binary-trust-strip"
                className="lp-trust-drawer"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              >
                <div className="lp-trust-inner">
                  <div className="lp-trust-row">
                    <b>Bundled runtime</b>
                    <code>Python 3.12 ships inside the installer — zero system Python or virtualenv setup.</code>
                  </div>
                  <div className="lp-trust-row">
                    <b>SHA-256</b>
                    {activeSha ? (
                      <>
                        <code>{activeSha}</code>
                        <CopyButton text={activeSha} label="Copy SHA" />
                      </>
                    ) : (
                      <code>
                        Signed release checksums published on{" "}
                        <a className="text-cyan" href={releaseUrl}>
                          16JoeTheCoder/elodev Releases
                        </a>
                        .
                      </code>
                    )}
                  </div>
                  <div className="lp-trust-row">
                    <b>Linux .deb</b>
                    <code>{DEB_COMMAND}</code>
                    <CopyButton text={DEB_COMMAND} label="Copy cmd" />
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Live /api/stats telemetry strip with graceful offline fallback */}
          <div className="lp-telemetry-bar" aria-label="Platform telemetry">
            <div className="lp-tel-cell">
              <span className="lp-tel-label">Curated Problem Bank</span>
              <span className="lp-tel-value tabular-nums">{problemCountDisplay.toLocaleString()} Problems</span>
              <span className="lp-tel-sub">Build · Debug · Extend tracks</span>
            </div>
            <div className="lp-tel-cell">
              <span className="lp-tel-label">Local Execution Engine</span>
              <span className="lp-tel-value tabular-nums">&lt;80ms Local Runner</span>
              <span className="lp-tel-sub">Bundled Python 3.12 · 2.5s loop guard</span>
            </div>
            <div className="lp-tel-cell">
              <span className="lp-tel-label">Monotonic Chess Ladder</span>
              <span className="lp-tel-value tabular-nums">400–2600+ Elo</span>
              <span className="lp-tel-sub">
                {st ? `${st.users.toLocaleString()} rated · ${st.verifiedSolves.toLocaleString()} verified` : "8 titles · rating never drops"}
              </span>
            </div>
          </div>
        </div>
      </header>

      {/* DESKTOP-PINNED SCRUBBED TELEMETRY TIMELINE + DRAWSVG CIRCUIT */}
      <section ref={pipeSectionRef} className="lp-pipe-wrap" aria-label="Local execution pipeline">
        <div className="bento-card lp-pipe-card">
          <div className="lp-sec-head" style={{ marginBottom: 0 }}>
            <div>
              <span className="lp-eyebrow">Deterministic Loop</span>
              <h2 className="lp-sec-title">Local speed, server-verified prestige.</h2>
            </div>
            <p className="lp-sec-desc">
              Every attempt executes locally with zero network round-trip. Claim a handle only when you want your
              passing solutions re-verified on the global leaderboard.
            </p>
          </div>

          <svg className="lp-pipe-svg" viewBox="0 0 1120 54" fill="none" aria-hidden="true">
            <path d="M24 27 H1096" stroke="rgba(148,163,184,0.16)" strokeWidth="2" />
            <path
              ref={pipeTraceRef}
              d="M24 27 H360 L388 12 H732 L760 27 H1096"
              stroke="url(#pipe-grad)"
              strokeWidth="2.5"
              strokeLinecap="square"
            />
            <path
              ref={pipeBranchRef}
              d="M360 27 L388 42 H732 L760 27"
              stroke="rgba(59,130,246,0.55)"
              strokeWidth="1.5"
              strokeDasharray="4 4"
            />
            <circle cx="24" cy="27" r="4" fill="#3B82F6" />
            <circle cx="560" cy="12" r="4" fill="#06B6D4" />
            <circle cx="1096" cy="27" r="4" fill="#E0F2FE" />
            <defs>
              <linearGradient id="pipe-grad" x1="24" y1="27" x2="1096" y2="27" gradientUnits="userSpaceOnUse">
                <stop stopColor="#3B82F6" />
                <stop offset="0.55" stopColor="#06B6D4" />
                <stop offset="1" stopColor="#E0F2FE" />
              </linearGradient>
            </defs>
          </svg>

          <div className="lp-pipe-grid">
            {PIPELINE_STAGES.map((stage, idx) => (
              <div key={stage.num} className="lp-pipe-step" data-active={activePipeStep === idx}>
                <span className="lp-pipe-num">{stage.num}</span>
                <h3>{stage.title}</h3>
                <p>{stage.desc}</p>
                <div className="lp-pipe-metric">
                  <span>{stage.metricLeft}</span>
                  <span className="text-cyan">{stage.metricRight}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 5 SHARP ASYMMETRIC BENTO TILES */}
      <section className="lp-container" aria-label="Core capabilities">
        <div className="lp-sec-head">
          <div>
            <span className="lp-eyebrow">Built For Flow</span>
            <h2 className="lp-sec-title">Five systems engineered for real mastery.</h2>
          </div>
          <p className="lp-sec-desc">
            No web IDE lag, no punitive streaks, no reinstalls when fresh problems ship.
          </p>
        </div>

        <div className="lp-bento">
          {/* TILE 1: CODE FLOW */}
          <article className="bento-card lp-tile lp-span-7 lp-bento-reveal">
            <div className="lp-tile-head">
              <div>
                <h2>Keyboard-first Code Flow</h2>
                <p className="lp-tile-sub">
                  Run tests, read instant line hints, grade difficulty, and advance—hands never leave home row.
                </p>
              </div>
              <span className="lp-tag">42ms PASS</span>
            </div>

            <div className="lp-flow-strip" role="tablist" aria-label="Execution cycle steps">
              {CODE_STEPS.map((step, idx) => (
                <button
                  key={step.key}
                  type="button"
                  role="tab"
                  aria-selected={activeCodeStep === idx}
                  data-active={activeCodeStep === idx}
                  className="lp-flow-node"
                  onClick={() => setActiveCodeStep(idx)}
                >
                  <kbd>{step.key}</kbd>
                  <span>{step.status}</span>
                </button>
              ))}
            </div>

            <div className="mono" style={{ fontSize: 12, color: "var(--ice)" }} aria-live="polite">
              &gt; {CODE_STEPS[activeCodeStep]?.detail}
            </div>

            <pre className="lp-code" data-lenis-prevent-horizontal>
              <code>
                <span className="lp-kw">def</span> <span className="lp-fn">longest_streak</span>(days:{" "}
                <span className="lp-fn">list</span>[int]) -&gt; int:{"\n"}
                {"    "}
                <span className="lp-str">"""Length of the longest run of consecutive ints."""</span>
                {"\n"}
                {"    "}seen = <span className="lp-fn">set</span>(days){"\n"}
                {"    "}best = 0{"\n"}
                {"    "}
                <span className="lp-kw">for</span> d <span className="lp-kw">in</span> seen:{"\n"}
                {"        "}
                <span className="lp-kw">if</span> d - 1 <span className="lp-kw">in</span> seen:{"\n"}
                {"            "}
                <span className="lp-kw">continue</span> <span className="lp-cm"># skip non-starts</span>
                {"\n"}
                {"        "}end = d{"\n"}
                {"        "}
                <span className="lp-kw">while</span> end + 1 <span className="lp-kw">in</span> seen:{"\n"}
                {"            "}end += 1{"\n"}
                {"        "}best = <span className="lp-fn">max</span>(best, end - d + 1){"\n"}
                {"    "}
                <span className="lp-kw">return</span> best
              </code>
            </pre>
          </article>

          {/* TILE 3 (paired top-right for 7/5 asymmetry): MONOTONIC CHESS ELO LADDER */}
          <article className="bento-card lp-tile lp-span-5 lp-bento-reveal">
            <div className="lp-tile-head">
              <div>
                <h2>Monotonic Chess Elo Ladder</h2>
                <p className="lp-tile-sub">Eight titles from 400 Novice to 2600+ GM with zero ceiling.</p>
              </div>
              <span className="lp-tag">400→2600+</span>
            </div>

            <ol className="lp-ladder" reversed>
              {[...ELO_TITLE_THRESHOLDS].reverse().map(([title, min]) => {
                const isGm = title === "GM";
                return (
                  <li
                    key={title}
                    className={isGm ? "lp-ladder-gm" : undefined}
                    style={{ ["--w" as string]: `${Math.round((min / ladderTop) * 100)}%` }}
                  >
                    <span>{title}</span>
                    <span className="mono">{isGm ? "2500–2600+" : `${min}+`}</span>
                  </li>
                );
              })}
            </ol>

            <div className="lp-guarantee">
              Non-punitive guarantee: failed runs and skips never subtract Elo. Only your best solves lift your rating.
            </div>
          </article>

          {/* TILE 2: LIVE SKILL TREE CANVAS (data-lenis-prevent) */}
          <article className="bento-card lp-tile lp-span-12 lp-bento-reveal">
            <div className="lp-tile-head">
              <div>
                <h2>Live Skill Graph · {skillNodes.length} Python competencies</h2>
                <p className="lp-tile-sub">
                  Master prerequisite nodes organically or pass a harder problem to skill-skip ahead. Drag to pan or use
                  controls to inspect.
                </p>
              </div>
              <span className="lp-tag">INTERACTIVE MAP</span>
            </div>

            <div className="lp-canvas-wrap" data-lenis-prevent-touch data-lenis-prevent-horizontal>
              <SkillTreeCanvas readOnly nodes={skillNodes} height={390} />
            </div>
          </article>

          {/* TILE 4: LIVE /badge/:handle.svg PREVIEW */}
          <article className="bento-card lp-tile lp-span-7 lp-bento-reveal">
            <div className="lp-tile-head">
              <div>
                <h2>Live GitHub README Badge</h2>
                <p className="lp-tile-sub">Auto-updates after every verified desktop sync.</p>
              </div>

              <div className="lp-seg" role="tablist" aria-label="Badge style" style={{ marginBottom: 0 }}>
                {(
                  [
                    ["card", "Card"],
                    ["pill", "Pill"],
                  ] as const
                ).map(([styleKey, styleLabel]) => {
                  const active = badgeStyle === styleKey;
                  return (
                    <button
                      key={styleKey}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-active={active}
                      className="lp-seg-btn"
                      onClick={() => setBadgeStyle(styleKey)}
                    >
                      {active && (
                        <motion.span layoutId="badge-style-pill" className="lp-seg-pill" transition={CTA_SPRING} />
                      )}
                      <span>{styleLabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="lp-badge-controls">
              <input
                className="lp-input"
                aria-label="Elodev handle"
                placeholder="Enter handle (e.g. your-handle)"
                value={badgeInput}
                maxLength={25}
                spellCheck={false}
                autoCapitalize="none"
                onChange={(e) => setBadgeInput(e.target.value)}
              />
              <CopyButton text={badgeMarkdown} label="Copy Markdown" />
            </div>

            {badgeInput && !validHandle && (
              <p className="text-warn" style={{ margin: 0, fontSize: 12 }}>
                Handles must be 3–24 chars: a–z, 0–9, _ or -.
              </p>
            )}

            <div className="lp-badge-stage">
              {badgeHandle && !badgeFailed ? (
                <img
                  src={API.badge(badgeHandle, badgeStyle)}
                  alt={`Elodev ${badgeStyle} badge for ${badgeHandle}`}
                  onError={() => setBadgeFailed(true)}
                />
              ) : badgeStyle === "pill" ? (
                <div className="lp-badge-mock lp-badge-mock--pill" aria-label="Sample pill badge preview">
                  <span style={{ color: "var(--cyan)", fontWeight: 700 }}>ELODEV</span>
                  <span style={{ color: "var(--ice)", fontWeight: 700 }}>@{shownHandle}</span>
                  <span style={{ color: "var(--pass)", fontWeight: 700 }}>1940 CM</span>
                </div>
              ) : (
                <div className="lp-badge-mock" aria-label="Sample card badge preview">
                  <div>
                    <div style={{ fontSize: 11, color: "var(--cyan)", letterSpacing: "0.08em" }}>ELODEV VERIFIED</div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: "var(--ice)", marginTop: 2 }}>
                      @{shownHandle}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                      {badgeFailed ? "Unclaimed handle · sample preview" : "Candidate Master · 64 solves"}
                    </div>
                  </div>
                  <div style={{ fontSize: 32, fontWeight: 800, color: "var(--cobalt)", letterSpacing: "-0.04em" }}>
                    1940
                  </div>
                </div>
              )}
            </div>

            <code className="lp-snippet">{badgeMarkdown}</code>
          </article>

          {/* TILE 5: ZERO-REINSTALL OTA PACKS TELEMETRY */}
          <article className="bento-card ambient-violet lp-tile lp-span-5 lp-bento-reveal">
            <div className="lp-tile-head">
              <div>
                <h2>Zero-Reinstall OTA Packs</h2>
                <p className="lp-tile-sub">
                  New problem banks hot-swap inside the app after SHA-256 verification—no installer required.
                </p>
              </div>
              <span className="lp-tag">{activePackVersion}</span>
            </div>

            <dl className="lp-pack-grid">
              <div className="lp-pack-stat">
                <dt>Active Pack</dt>
                <dd>{activePackVersion}</dd>
              </div>
              <div className="lp-pack-stat">
                <dt>Problems</dt>
                <dd>{problemCountDisplay.toLocaleString()}</dd>
              </div>
              <div className="lp-pack-stat">
                <dt>Rated Players</dt>
                <dd>{ratedPlayersDisplay}</dd>
              </div>
              <div className="lp-pack-stat">
                <dt>Verified Solves</dt>
                <dd>{verifiedSolvesDisplay}</dd>
              </div>
            </dl>

            <p className="lp-tile-sub" style={{ fontSize: 12 }}>
              {pk?.publishedAt
                ? `Published ${new Date(pk.publishedAt).toLocaleDateString()} · verified against R2 manifest SHA-256.`
                : "Offline fallback active — desktop ships with its own verified core pack."}
            </p>

            <div className="lp-pack-actions">
              <Link className="lp-btn small primary" to="/packs" viewTransition>
                Inspect pack changelog →
              </Link>
              <Link className="lp-btn small" to="/leaderboard" viewTransition>
                Leaderboard
              </Link>
              <Link className="lp-btn small" to="/docs" viewTransition>
                How Elo works
              </Link>
            </div>
          </article>
        </div>
      </section>
    </div>
  );
}
