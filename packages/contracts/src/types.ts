/**
 * ELODEV FROZEN CONTRACTS — single source of truth for every TS surface
 * (desktop webview, web SPA, Cloudflare Worker, smoke tests).
 *
 * Wire format: camelCase JSON everywhere (Tauri IPC, HTTP API, sandbox).
 * On-disk pack files (manifest.json + packs/bN/elo_XXX.json) are snake_case;
 * Rust deserializes them via #[serde(alias)] (see apps/desktop/src-tauri/src/contracts.rs),
 * TS pack readers must use `fromRawProblem()` below.
 *
 * Shared deterministic rules (Elo, titles, skill states, badges) live in ./elo.ts
 * and are mirrored 1:1 by apps/desktop/src-tauri/src/elo_engine.rs.
 */

// ───────────────────────────── Core enums ─────────────────────────────

export type EloTitle =
  | "Novice"
  | "Apprentice"
  | "Practitioner"
  | "Specialist"
  | "CM"
  | "Master"
  | "IM"
  | "GM";

/** Lower bound (inclusive) of each title band. 400 is the absolute floor. */
export const ELO_TITLE_THRESHOLDS: ReadonlyArray<readonly [EloTitle, number]> = [
  ["Novice", 400],
  ["Apprentice", 800],
  ["Practitioner", 1200],
  ["Specialist", 1600],
  ["CM", 1900],
  ["Master", 2100],
  ["IM", 2300],
  ["GM", 2500],
] as const;

export const ELO_FLOOR = 400;
/** Placement options offered by PlacementBar (inclusive range, step 100). */
export const PLACEMENT_MIN = 400;
export const PLACEMENT_MAX = 1900;
export const PROVISIONAL_SOLVES = 2;
/** A solve counts toward locking provisional placement when problem.elo >= placementElo - PROVISIONAL_BAND_SLACK. */
export const PROVISIONAL_BAND_SLACK = 200;
/** Hidden practice-difficulty recalibration bounds (inclusive). Never affects visible Elo or placement floor. */
export const RECALIBRATE_MIN = 100;
export const RECALIBRATE_MAX = 3500;

export type ProblemMode = "build" | "debug" | "extend";
export type SkillState = "locked" | "unlocked" | "practiced" | "mastered";
/** Self-reported difficulty after a pass, or "fail" for an abandoned/failed attempt (never lowers visible Elo). */
export type Grade = "easy" | "hard" | "fail";
export type BadgeTier = "bronze" | "silver" | "gold" | "cobalt";

// ───────────────────────────── Rating ─────────────────────────────

export interface UserRatingState {
  /** Visible chess-style Elo. Monotonic non-decreasing. Floor 400, no ceiling. */
  elo: number;
  /** "1200?" while provisional, otherwise "1450". */
  displayElo: string;
  title: EloTitle;
  provisional: boolean;
  /** 0..PROVISIONAL_SOLVES. 0 once locked. */
  provisionalSolvesLeft: number;
  /** null until the first-run PlacementBar choice (or skip → 400). */
  placementElo: number | null;
  peakElo: number;
  totalSolves: number;
}

// ───────────────────────────── Problems & packs ─────────────────────────────

export interface ProblemRecord {
  id: string; // "elo_001"
  slug: string;
  title: string;
  elo: number; // 400..2500
  mode: ProblemMode;
  estimatedMinutes: number;
  skills: string[];
  promptMd: string;
  starterCode: string;
  testsPy: string;
  hints: string[]; // exactly 3
  /** Present in packs and cloud D1. Desktop IPC NEVER sends it to the webview (skip_serializing). */
  referenceSolution?: string;
}

/** Exact on-disk shape of packs/bN/elo_XXX.json (snake_case). */
export interface RawProblemFile {
  id: string;
  slug: string;
  title: string;
  elo: number;
  mode: ProblemMode;
  estimated_minutes: number;
  skills: string[];
  prompt_md: string;
  starter_code: string;
  reference_solution: string;
  tests_py: string;
  hints: string[];
}

export function fromRawProblem(raw: RawProblemFile): ProblemRecord {
  return {
    id: raw.id,
    slug: raw.slug,
    title: raw.title,
    elo: raw.elo,
    mode: raw.mode,
    estimatedMinutes: raw.estimated_minutes,
    skills: raw.skills,
    promptMd: raw.prompt_md,
    starterCode: raw.starter_code,
    testsPy: raw.tests_py,
    hints: raw.hints,
    referenceSolution: raw.reference_solution,
  };
}

export interface PackProblemEntry {
  id: string;
  slug: string;
  title: string;
  elo: number;
  mode: ProblemMode;
  estimatedMinutes: number;
  skills: string[];
  /** Relative path inside the pack zip, e.g. "packs/b1/elo_001.json". */
  path: string;
  /** Hex SHA-256 of that file's bytes. */
  sha256: string;
}

/**
 * manifest.json at the root of every pack zip (and the repo root).
 * On disk it is snake_case: pack_id, total_problems, counts_by_elo_band,
 * counts_by_mode, skill_index, problems[].estimated_minutes, files.
 */
export interface PackManifest {
  packId: string; // "elodev-core"
  version: string; // semver "1.0.0"
  totalProblems: number;
  countsByEloBand: Record<string, number>;
  countsByMode: Record<ProblemMode, number>;
  skillIndex: Record<string, string[]>;
  problems: PackProblemEntry[];
  /** path → hex sha256 for every problem file in the zip. */
  files: Record<string, string>;
}

/** Pack zip layout (OTA + bundled): manifest.json, packs/bN/elo_XXX.json..., skill_tree.json */
export const PACK_ZIP_MANIFEST_PATH = "manifest.json";
export const PACK_ZIP_SKILL_TREE_PATH = "skill_tree.json";
export const BUNDLED_PACK_RESOURCE = "resources/elodev-core.zip";

/** GET /api/packs/manifest.json — what the desktop polls for OTA. */
export interface RemotePackIndex {
  packId: string;
  activeVersion: string;
  /** Hex SHA-256 of the whole zip. Desktop MUST verify before swapping. */
  sha256: string;
  /** Absolute URL: https://elodev.josefyang.com/api/packs/download/<version> */
  url: string;
  sizeBytes: number;
  problemCount: number;
  publishedAt: string; // ISO-8601
  releaseNotes: string;
}

export interface PackRelease {
  version: string;
  sha256: string;
  r2Key: string;
  problemCount: number;
  releaseNotes: string;
  isActive: boolean;
  publishedAt: string; // ISO-8601
}

export interface PackSyncStatus {
  activeVersion: string;
  source: "bundled" | "ota";
  problemCount: number;
  /** true if this call downloaded + hot-swapped a new pack. */
  updated: boolean;
  /** Non-fatal error message (offline etc). Never thrown for offline. */
  error: string | null;
}

// ───────────────────────────── Skill tree ─────────────────────────────

/** Static DAG node from packages/contracts/src/skill_tree.json. */
export interface SkillTreeNodeDef {
  id: string;
  label: string;
  prereqs: string[];
  tier: number; // 0..8 longest-path depth
  minElo: number;
  problemCount: number;
}

export interface SkillTreeFile {
  version: string;
  excluded: string[];
  nodes: SkillTreeNodeDef[];
}

/** Runtime node passed to <SkillTreeCanvas nodes={...} />. */
export interface SkillNodeData {
  id: string;
  label: string;
  prereqs: string[];
  tier: number;
  minElo: number;
  state: SkillState;
  /** 0..1 progress toward mastery (solvedCount / masteryTarget, clamped). */
  xp: number;
  solvedCount: number;
  problemCount: number;
}

/** <SkillTreeCanvas onSelectSkill={(skillId, action) => ...} /> action. */
export type SkillLaunchAction = "grind" | "skip";

// ───────────────────────────── Runs ─────────────────────────────

export interface TestCaseResult {
  name: string; // pytest node name, e.g. "test_standard_numeric_bill"
  passed: boolean;
  /** Assertion / exception summary for failures, null on pass. */
  message: string | null;
  /** Best-effort parsed "expected" side of a failing assert, null if unavailable. */
  expected: string | null;
  /** Best-effort parsed "actual" side of a failing assert, null if unavailable. */
  actual: string | null;
}

export type AstHintKind = "missing_return" | "assign_vs_compare" | "mutate_while_iterating";

export interface AstHint {
  kind: AstHintKind;
  line: number; // 1-based
  message: string;
}

export interface RunResult {
  problemId: string;
  /** true iff every test passed and no timeout/error. */
  passed: boolean;
  passedCount: number;
  totalCount: number;
  tests: TestCaseResult[];
  stdout: string; // truncated to 8 KiB
  stderr: string; // truncated to 8 KiB
  hints: AstHint[];
  durationMs: number; // wall time of the user-code run
  timedOut: boolean; // hard 2.5s timeout hit
  /** Syntax/import/internal error summary; null when tests executed. */
  error: string | null;
}

export const RUN_TIMEOUT_MS = 2500;

export interface CompletionItem {
  label: string;
  /** jedi completion type: "function" | "module" | "class" | "keyword" | "statement" | "instance" | "param" | "path" | "property" */
  kind: string;
  detail: string | null;
}

// ───────────────────────────── Badges & profile ─────────────────────────────

export type BadgeKind = "solves" | "mode" | "mastered" | "elo" | "streak";

/** Declarative badge rule from packages/contracts/src/badges.json. */
export interface BadgeDef {
  id: string;
  label: string;
  description: string;
  tier: BadgeTier;
  kind: BadgeKind;
  threshold: number;
  /** "skill_count": the threshold is the number of skills in the active tree and `threshold` is ignored. */
  dynamicThreshold?: "skill_count";
  mode?: ProblemMode;
}

export interface BadgeData {
  id: string;
  label: string;
  description: string;
  tier: BadgeTier;
  earned: boolean;
  earnedAt: string | null; // ISO-8601
  /** 0..1 progress toward threshold. */
  progress: number;
}

/** cmd_get_profile → desktop local profile. */
export interface LocalProfile {
  rating: UserRatingState;
  totalSolves: number;
  /** local_solves rows with synced = 0. Drives "Offline • N solves ready to claim". */
  unsyncedSolves: number;
  masteredSkills: number;
  practicedSkills: number;
  solvesByMode: Record<ProblemMode, number>;
  streakDays: number;
  badges: BadgeData[];
  /** null while anonymous. */
  claimedHandle: string | null;
  activePackVersion: string;
}

export interface PublicProfileData {
  handle: string;
  displayName: string;
  avatarUrl: string | null;
  rating: { elo: number; title: EloTitle; peakElo: number; provisional: boolean };
  totalSolves: number;
  masteredCount: number;
  skills: SkillNodeData[];
  badges: BadgeData[];
  recentSolves: { problemId: string; title: string; elo: number; mode: ProblemMode; solvedAt: string }[];
  joinedAt: string;
}

export interface LeaderboardEntry {
  rank: number;
  handle: string;
  displayName: string;
  avatarUrl: string | null;
  elo: number;
  title: EloTitle;
  masteredCount: number;
  totalSolves: number;
}

export interface LeaderboardResponse {
  entries: LeaderboardEntry[];
  total: number;
}

export interface SiteStats {
  users: number;
  verifiedSolves: number;
  activePackVersion: string | null;
  problemCount: number;
}

export interface DownloadInfo {
  version: string | null;
  exe: { url: string; sha256: string | null } | null;
  deb: { url: string; sha256: string | null } | null;
  releaseUrl: string;
}

// ───────────────────────────── Claim / auth ─────────────────────────────

export interface ClaimSolveItem {
  /** Desktop local_solves.id (UUID v4). Idempotency key per user. */
  localId: string;
  problemId: string;
  packVersion: string;
  code: string; // the passing submission, re-verified server-side
  grade: Exclude<Grade, "fail">;
  skipAttempt: boolean;
  /** Skill this problem was served for (grind/skip). Required when skipAttempt is true. */
  skillId: string | null;
  elapsedMs: number;
  solvedAt: string; // ISO-8601
  /** Solved with the reference in view: synced, but worth no Elo or provisional credit. Absent = false. */
  assisted?: boolean;
}

/** POST /api/sync/claim (Bearer session token). Max 200 items/request; server verifies in /verify-batch chunks of 10. */
export interface ClaimSyncRequest {
  deviceId: string;
  placementElo: number | null;
  items: ClaimSolveItem[];
}

export interface ClaimSyncResponse {
  accepted: string[]; // localIds (newly verified OR already present — idempotent)
  rejected: { localId: string; reason: string }[];
  profile: PublicProfileData;
}

export const CLAIM_MAX_ITEMS = 200;

/** Web /claim page query: /claim?port=<1024-65535>&state=<b64url>&challenge=<b64url S256> */
export interface LoopbackClaimParams {
  port: number;
  state: string;
  challenge: string;
}

export type OAuthProvider = "google" | "github";

/** POST /api/auth/exchange — desktop, from the loopback callback. The code works once and lives 60 s. */
export interface AuthExchangeRequest {
  code: string;
  codeVerifier: string; // S256 pre-image of LoopbackClaimParams.challenge
}

export interface AuthUser {
  handle: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface AuthExchangeResponse {
  sessionToken: string; // opaque; sent as `Authorization: Bearer`, 90-day sliding expiry
  expiresAt: string;
  user: AuthUser;
}

/** cmd_start_loopback_claim result. */
export interface ClaimResult {
  handle: string;
  syncedCount: number;
  rejectedCount: number;
  profileUrl: string; // https://elodev.josefyang.com/u/<handle>
}

// ───────────────────────────── Sandbox ─────────────────────────────

export interface BatchVerifyItem {
  id: string; // caller correlation id (localId or staging id)
  code: string; // written to solution.py
  testsPy: string; // written to test_solution.py
}

/** POST {SANDBOX_URL}/verify-batch, header X-Sandbox-Secret. Max 10 items. */
export interface BatchVerifyRequest {
  items: BatchVerifyItem[];
}

export interface BatchVerifyResult {
  id: string;
  passed: boolean;
  passedCount: number;
  totalCount: number;
  durationMs: number;
  timedOut: boolean;
  error: string | null;
  output: string; // truncated pytest output, 4 KiB max
}

export interface BatchVerifyResponse {
  results: BatchVerifyResult[];
}

export const VERIFY_BATCH_MAX = 10;

// ───────────────────────────── Admin ─────────────────────────────

/** "publishing" is the short-lived claim held while a release is being built and uploaded. */
export type StagingStatus = "pending_review" | "approved" | "publishing" | "rejected" | "published";

export interface StagingItem {
  id: string;
  problemId: string;
  title: string;
  elo: number;
  mode: ProblemMode;
  skills: string[];
  status: StagingStatus;
  verifyPassed: boolean;
  verifyReport: BatchVerifyResult | null;
  submittedBy: string;
  createdAt: string;
  reviewedAt: string | null;
}

export interface PinStatus {
  configured: boolean;
  enabled: boolean;
  updatedAt: string | null;
}

export interface PublishRequestItem {
  id: string;
  version: string;
  releaseNotes: string;
  requestedBy: string;
  status: "pending" | "published" | "rejected";
  createdAt: string;
}

export interface AdminQueueResponse {
  staging: StagingItem[];
  publishRequests: PublishRequestItem[];
  releases: PackRelease[];
  pin: PinStatus;
}

// ───────────────────────────── HTTP routes (Worker) ─────────────────────────────

export const API = {
  stats: "/api/stats", // GET → SiteStats
  downloads: "/api/downloads", // GET → DownloadInfo
  leaderboard: "/api/leaderboard", // GET ?limit=&offset= → LeaderboardResponse
  profile: (handle: string) => `/api/profile/${encodeURIComponent(handle)}`, // GET → PublicProfileData
  skillTree: "/api/skills/tree", // GET → SkillNodeData[] (anonymous preview states)
  badge: (handle: string, style: "card" | "pill" = "card") =>
    `/badge/${encodeURIComponent(handle)}.svg?style=${style}`, // GET → image/svg+xml
  packManifest: "/api/packs/manifest.json", // GET → RemotePackIndex
  packDownload: (version: string) => `/api/packs/download/${encodeURIComponent(version)}`, // GET → application/zip
  packReleases: "/api/packs/releases", // GET → PackRelease[]
  authStart: (provider: OAuthProvider) => `/api/auth/start/${provider}`, // GET ?desktop_port=&desktop_state=&desktop_challenge= → 302
  authCallback: (provider: OAuthProvider) => `/api/auth/callback/${provider}`, // GET, called by the provider → 302
  authExchange: "/api/auth/exchange", // POST AuthExchangeRequest → AuthExchangeResponse
  authLogout: "/api/auth/logout", // POST (Bearer or cookie) → {ok:true}
  syncClaim: "/api/sync/claim", // POST ClaimSyncRequest → ClaimSyncResponse
  adminQueue: "/api/admin/queue", // GET → AdminQueueResponse
  adminApprove: (id: string) => `/api/admin/queue/${encodeURIComponent(id)}/approve`, // POST
  adminReject: (id: string) => `/api/admin/queue/${encodeURIComponent(id)}/reject`, // POST {reason}
  adminPublish: "/api/admin/publish", // POST {version, releaseNotes, publishRequestId?} → PackRelease
  adminRollback: "/api/admin/rollback", // POST {version?} → PackRelease (no version = previous release)
  adminPinSet: "/api/admin/pin/set", // POST {pin} (6–8 digits) → PinStatus
  adminPinDisarm: "/api/admin/pin/disarm", // POST → PinStatus
  adminPinArm: "/api/admin/pin/arm", // POST → PinStatus
  adminPinResetLockout: "/api/admin/pin/reset-lockout", // POST → {ok:true}
  mcp: "/mcp",
} as const;

export const PUBLIC_ORIGIN = "https://elodev.josefyang.com";

/** Uniform JSON error body for every non-2xx API response. */
export interface ApiError {
  error: string;
  detail?: string;
}

// ───────────────────────────── Preferences ─────────────────────────────

export type ThemeMode = "dark" | "light";
export type LayoutPreset = "side-by-side" | "zen";

/** Persisted by Rust as one JSON row. Out-of-range numbers are clamped there. */
export interface UserPreferences {
  theme: ThemeMode;
  layoutPreset: LayoutPreset;
  /** Prompt pane width, 25..75. */
  splitPercent: number;
  fimGhostText: boolean;
  launchToEditor: boolean;
  /** 10..32 */
  fontSize: number;
  /** 2 | 4 */
  tabWidth: number;
  wordWrap: boolean;
  lineNumbers: boolean;
  autocompleteEnabled: boolean;
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  theme: "dark",
  layoutPreset: "side-by-side",
  splitPercent: 40,
  fimGhostText: false,
  launchToEditor: true,
  fontSize: 14,
  tabWidth: 4,
  wordWrap: false,
  lineNumbers: true,
  autocompleteEnabled: true,
};

export const DRAFT_MAX_BYTES = 256 * 1024;

export interface ReferenceSolutionResult {
  problemId: string;
  referenceSolution: string;
}

// ───────────────────────────── Tauri IPC (frozen) ─────────────────────────────

/**
 * Argument objects are passed to invoke() with camelCase keys; Tauri maps
 * them to the snake_case Rust parameter names automatically.
 */
export interface IpcCommands {
  cmd_run_code: { args: { problemId: string; code: string }; result: RunResult };
  /** Records a graded attempt. "easy"/"hard" REQUIRE a passing cmd_run_code for this problemId+code in this session. */
  cmd_submit_rating: {
    args: { problemId: string; code: string; grade: Grade; skipAttempt: boolean; elapsedMs: number; assisted?: boolean };
    result: UserRatingState;
  };
  /** skillId: grind/skip that skill; omitted → FSRS-due review or adaptive pick. */
  cmd_next_problem: { args: { skillId: string | null; skipAttempt: boolean }; result: NextProblem };
  cmd_get_skill_tree: { args: Record<string, never>; result: SkillNodeData[] };
  /** elo in PLACEMENT_MIN..PLACEMENT_MAX step 100. Only allowed while placementElo is null. */
  cmd_set_placement: { args: { elo: number }; result: UserRatingState };
  /** Changes only hidden practice difficulty (clamped to RECALIBRATE_MIN..RECALIBRATE_MAX). Never changes visible Elo, placementElo, or the floor. */
  cmd_recalibrate_difficulty: { args: { elo: number }; result: UserRatingState };
  cmd_sync_packs: { args: Record<string, never>; result: PackSyncStatus };
  /** line 1-based, column 0-based (jedi convention). */
  cmd_autocomplete_python: { args: { code: string; line: number; column: number }; result: CompletionItem[] };
  cmd_get_profile: { args: Record<string, never>; result: LocalProfile };
  cmd_start_loopback_claim: { args: Record<string, never>; result: ClaimResult };
  /** Rejects unless the problem was already passed (stored solve, or a passing run in this session). */
  cmd_get_reference_solution: { args: { problemId: string }; result: ReferenceSolutionResult };
  /** code: at most DRAFT_MAX_BYTES of UTF-8. */
  cmd_save_draft: { args: { problemId: string; code: string }; result: void };
  cmd_load_draft: { args: { problemId: string }; result: string | null };
  cmd_get_preferences: { args: Record<string, never>; result: UserPreferences };
  /** Returns the stored (clamped) value. */
  cmd_set_preferences: { args: { prefs: UserPreferences }; result: UserPreferences };
  cmd_check_update: { args: Record<string, never>; result: AppUpdateInfo | null };
}

export type IpcCommandName = keyof IpcCommands;

export type NextProblemReason = "fsrs_due" | "adaptive" | "skill_grind" | "skill_skip" | "placement";

export interface NextProblem {
  problem: ProblemRecord;
  reason: NextProblemReason;
  /** The skill targeted (grind/skip), else null. */
  skillId: string | null;
  skipAttempt: boolean;
}

/** Tauri events emitted by Rust (listen() names + payloads). */
export const IPC_EVENTS = {
  /** payload: PackSyncStatus — emitted after an OTA hot-swap. */
  packsUpdated: "packs://updated",
  /** payload: AppUpdateInfo */
  appUpdate: "app://update-available",
  /** payload: { stage: "waiting_browser" | "exchanging" | "syncing" | "done" | "error"; message: string | null } */
  claimProgress: "claim://progress",
} as const;

export interface AppUpdateInfo {
  version: string;
  notes: string | null;
  /** "auto": tauri-plugin-updater can install in place (Windows NSIS).
   *  "manual-deb": Linux .deb install — show release URL, never self-patch. */
  kind: "auto" | "manual-deb";
  url: string;
}

export interface ClaimProgressEvent {
  stage: "waiting_browser" | "exchanging" | "syncing" | "done" | "error";
  message: string | null;
}

/** Typed invoke helper signature for the desktop webview. */
export type TypedInvoke = <K extends IpcCommandName>(
  cmd: K,
  args: IpcCommands[K]["args"],
) => Promise<IpcCommands[K]["result"]>;
