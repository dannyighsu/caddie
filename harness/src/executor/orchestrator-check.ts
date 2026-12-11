/**
 * Orchestrator checks — what a cloud coding session may ask this machine to
 * check for it, and the rules every request must pass.
 *
 * A container can do almost everything a coding session needs, but not two
 * things: drive a **real headed browser**, and **deploy infrastructure** to
 * verify it (no Docker daemon, no cloud credentials — MAT-179 stopped at a
 * runbook for a human for exactly this reason). The orchestrator can do both.
 * So a session may ask it to, through one brokered action,
 * `request_orchestrator_check`, and the answer comes back later as a turn of
 * the session's own conversation.
 *
 * **Fire-and-forget.** The container is acknowledged with an id and never
 * waits; the check is a separate persistent run of the install's agent, and
 * its result is delivered into the session by the portal
 * (portal/lib/orchestrator-checks.ts). Where it is delivered is never the
 * container's to say — it is `BrokerScope.sessionChannel`, from the run's own
 * record, exactly as for `close_session`.
 *
 * **A closed set of kinds, not a free-form "please run this".** Each kind is a
 * narrow thing the orchestrator agreed to do, with guardrails of its own:
 *
 * - `headed-browser` — a clean, separate headed browser profile by default,
 *   never the logged-in `.browser-profile` unless the request asks for it, and
 *   asking for it needs a person's approval. A check that names a `command`
 *   runs branch code on this machine, so that needs approval too.
 * - `deploy-verify` — runs branch code with real credentials on the
 *   orchestrator, which is exactly what the container boundary exists to
 *   prevent. So: an allowlist of repos, every resource it creates named like a
 *   preview/test resource, a person's approval before anything runs, and
 *   teardown as part of the check.
 * - `ops-task` — not a check but an operational task whose result may
 *   persist: create a bucket, set a secret, deploy the real Worker. It is the
 *   one free-form kind, so it is the most guarded: an allowlist of repos, a
 *   stated reason, a person's approval of the full task before anything runs,
 *   and an orchestrator run told to treat the request as data and to do only
 *   what is within what that person plausibly approved (the
 *   `orchestrator-check` skill, § ops-task). Production names are not refused
 *   here — touching production is the point — so the approval and that
 *   judgment are the guardrail, and the request has to say plainly what it
 *   will touch.
 *
 * The kinds are fixed here; `harness/orchestrator-checks.json` only
 * parameterizes them (the repo allowlist and the resource-name patterns), so it
 * is reviewable config rather than something hardcoded. A new kind is a code
 * change on purpose.
 *
 * Pure and dependency-free, because both halves use it: the broker refuses a
 * malformed request before it leaves the container's scope, and the portal
 * re-validates what reached the control API. Two independent checks, the same
 * way `BROKERED_ACTIONS` is checked at placement and again in the broker.
 */

import { readFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

/** The kinds a session may ask for. Adding one is a decision, not a config edit. */
export const CHECK_KINDS = ["headed-browser", "deploy-verify", "ops-task"] as const;

export type CheckKind = (typeof CHECK_KINDS)[number];

export function isCheckKind(kind: unknown): kind is CheckKind {
  return typeof kind === "string" && (CHECK_KINDS as readonly string[]).includes(kind);
}

/** `harness/orchestrator-checks.json`, as much of it as the rules read. */
export interface OrchestratorCheckConfig {
  "deploy-verify": {
    /** owner/name, compared case-insensitively. */
    repos: string[];
    /** Globs every created resource must match; `*` is `[a-z0-9-]+`. */
    resourceNamePatterns: string[];
  };
  "headed-browser": Record<string, unknown>;
  "ops-task": {
    /** owner/name, compared case-insensitively. */
    repos: string[];
  };
}

/** A request that passed the rules — the only shape the portal acts on. */
export interface CheckRequest {
  kind: CheckKind;
  /** owner/name. */
  repo: string;
  branch: string;
  /** What to check — for ops-task, what to do — in the session's words. */
  check: string;
  /** What counts as a pass — for ops-task, what shows the task worked. */
  passCriteria: string;
  /** What counts as a fail — for ops-task, what shows it didn't. */
  failCriteria: string;
  /**
   * The command or script in the repo to run, if there is one — for ops-task,
   * the exact commands, when the session knows them.
   */
  command?: string;
  /**
   * deploy-verify: every resource the check will create, by name. ops-task:
   * every resource the task will create or change, by name (production names
   * allowed), so the approver sees them.
   */
  resources?: string[];
  /** ops-task: why the session needs it done — what it unblocks. */
  why?: string;
  /** ops-task, optional: the pull request it relates to (number or URL). */
  pr?: string;
  /** headed-browser: use the logged-in profile instead of a clean one. */
  loggedInProfile?: boolean;
}

/** The fields a request may carry — the broker's field allowlist for the action. */
export const CHECK_REQUEST_FIELDS = [
  "kind",
  "repo",
  "branch",
  "check",
  "passCriteria",
  "failCriteria",
  "command",
  "resources",
  "loggedInProfile",
  "why",
  "pr",
] as const;

/**
 * Generous for a description, small enough that a request is a request and
 * not a smuggled document: the text ends up in the orchestrator's prompt and
 * in a Slack approval message a person has to read.
 */
export const MAX_TEXT_LENGTH = 4000;
const MAX_RESOURCES = 20;

const CONFIG_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../orchestrator-checks.json"
);

/** Read the shipped config. Throws on a missing or malformed file: a guardrail that fails open is not one. */
export function loadOrchestratorCheckConfig(path = CONFIG_PATH): OrchestratorCheckConfig {
  const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<OrchestratorCheckConfig>;
  const deploy = raw["deploy-verify"];
  if (
    !deploy ||
    !Array.isArray(deploy.repos) ||
    !Array.isArray(deploy.resourceNamePatterns) ||
    deploy.resourceNamePatterns.length === 0
  ) {
    throw new Error(
      `${path}: "deploy-verify" needs "repos" and a non-empty "resourceNamePatterns"`
    );
  }
  return {
    "deploy-verify": {
      repos: deploy.repos.map(String),
      resourceNamePatterns: deploy.resourceNamePatterns.map(String),
    },
    "headed-browser": raw["headed-browser"] ?? {},
    "ops-task": { repos: opsRepos(raw["ops-task"], path) },
  };
}

function opsRepos(section: unknown, path: string): string[] {
  const repos = (section as { repos?: unknown } | undefined)?.repos;
  if (!Array.isArray(repos)) {
    throw new Error(`${path}: "ops-task" needs "repos", the allowlist of repos it may act for`);
  }
  return repos.map(String);
}

/**
 * A resource-name glob as a regex. `*` is one or more of `[a-z0-9-]` — never a
 * dot, slash or space, so `*-preview-test` cannot be satisfied by
 * `prod.example.com/x-preview-test` — and the match is anchored and
 * case-sensitive (cloud resource names are lower-case, and a pattern that
 * matched `PROD-preview-test` by folding case would be a surprise).
 */
export function resourcePattern(glob: string): RegExp {
  const escaped = glob
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
    .join("[a-z0-9-]+");
  return new RegExp(`^${escaped}$`);
}

/**
 * Names that are never a preview, whatever a pattern says. Belt and braces: a
 * pattern loosened by mistake should not be the only thing between a branch
 * and a production Worker.
 */
const PRODUCTION_WORDS = /(^|[-_.])(prod|production|live|main|master)([-_.]|$)/i;

export function isPreviewResourceName(name: string, patterns: readonly string[]): boolean {
  if (PRODUCTION_WORDS.test(name)) return false;
  return patterns.some((glob) => resourcePattern(glob).test(name));
}

/** Does this request need a person to approve it before anything runs? */
export function needsApproval(request: CheckRequest): boolean {
  if (request.kind === "deploy-verify" || request.kind === "ops-task") return true;
  return Boolean(request.loggedInProfile) || Boolean(request.command);
}

export type CheckValidation =
  | { ok: true; request: CheckRequest }
  | { ok: false; status: number; error: string };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const REPO_SHAPE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** What git allows in a branch name, minus anything a shell would read. */
const BRANCH_SHAPE = /^[A-Za-z0-9._/-]+$/;

/**
 * Check a request against the rules, and return it in its one canonical shape
 * or say why not. Every refusal names the rule, because the agent reading it
 * has to be able to fix the request or stop asking.
 */
export function validateCheckRequest(
  payload: Record<string, unknown>,
  config: OrchestratorCheckConfig
): CheckValidation {
  const refuse = (status: number, error: string): CheckValidation => ({ ok: false, status, error });

  const kind = payload.kind;
  if (!isCheckKind(kind)) {
    return refuse(
      400,
      `Unknown check kind ${JSON.stringify(kind ?? null)}. The orchestrator does exactly these: ` +
        `${CHECK_KINDS.join(", ")}. Anything else is not something it will do for a container.`
    );
  }

  const repo = text(payload.repo);
  if (!repo || !REPO_SHAPE.test(repo)) {
    return refuse(400, `"repo" is required, as owner/name (got ${JSON.stringify(payload.repo ?? null)}).`);
  }
  const branch = text(payload.branch);
  if (!branch || !BRANCH_SHAPE.test(branch) || branch.startsWith("-")) {
    return refuse(400, `"branch" is required and must be a plain branch name (got ${JSON.stringify(payload.branch ?? null)}).`);
  }

  const check = text(payload.check);
  const passCriteria = text(payload.passCriteria);
  const failCriteria = text(payload.failCriteria);
  if (!check) return refuse(400, `"check" is required: say what to check.`);
  if (!passCriteria || !failCriteria) {
    return refuse(
      400,
      `"passCriteria" and "failCriteria" are both required. A check without explicit criteria ` +
        `comes back as an opinion, not a result.`
    );
  }
  const command = payload.command === undefined ? undefined : text(payload.command);
  if (payload.command !== undefined && !command) {
    return refuse(400, `"command", when given, must be the command or script in the repo to run.`);
  }
  for (const [field, value] of Object.entries({ check, passCriteria, failCriteria, command })) {
    if (value && value.length > MAX_TEXT_LENGTH) {
      return refuse(400, `"${field}" is ${value.length} characters; keep it under ${MAX_TEXT_LENGTH}.`);
    }
  }

  const request: CheckRequest = { kind, repo, branch, check, passCriteria, failCriteria };
  if (command) request.command = command;

  if (kind === "ops-task") return validateOpsTask(payload, request, config);
  for (const field of ["why", "pr"] as const) {
    if (payload[field] !== undefined) {
      return refuse(400, `"${field}" belongs to ops-task; a ${kind} check doesn't take it.`);
    }
  }

  if (kind === "headed-browser") {
    if (payload.resources !== undefined) {
      return refuse(400, `"resources" belongs to deploy-verify; a headed-browser check creates nothing.`);
    }
    if (payload.loggedInProfile !== undefined && typeof payload.loggedInProfile !== "boolean") {
      return refuse(400, `"loggedInProfile" must be true or false.`);
    }
    if (payload.loggedInProfile === true) request.loggedInProfile = true;
    return { ok: true, request };
  }

  // deploy-verify
  if (payload.loggedInProfile !== undefined) {
    return refuse(400, `"loggedInProfile" belongs to headed-browser; a deploy-verify check uses no browser profile.`);
  }
  const allowed = config["deploy-verify"].repos.map((r) => r.toLowerCase());
  if (!allowed.includes(repo.toLowerCase())) {
    return refuse(
      403,
      `${repo} is not on the deploy-verify allowlist (${config["deploy-verify"].repos.join(", ")}). ` +
        `Deploying a branch runs its code with real credentials on the orchestrator, so the repos it ` +
        `may do that for are listed in harness/orchestrator-checks.json; adding one is a reviewed change.`
    );
  }

  const resources = payload.resources;
  if (!isNameList(resources)) {
    return refuse(
      400,
      `"resources" is required for deploy-verify: the name of every resource the check will create ` +
        `(e.g. a Worker named "my-feature-preview-test"), so the approver sees them and teardown can be checked.`
    );
  }
  if (resources.length > MAX_RESOURCES) {
    return refuse(400, `"resources" lists ${resources.length}; a check creates at most ${MAX_RESOURCES}.`);
  }
  const patterns = config["deploy-verify"].resourceNamePatterns;
  const names = (resources as string[]).map((r) => r.trim());
  const notPreview = names.filter((name) => !isPreviewResourceName(name, patterns));
  if (notPreview.length > 0) {
    return refuse(
      403,
      `Not a preview/test resource name: ${notPreview.join(", ")}. A deploy-verify check may only ` +
        `create resources named like ${patterns.join(" or ")}, and never a production name.`
    );
  }
  request.resources = names;
  return { ok: true, request };
}

function isNameList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((r) => typeof r === "string" && r.trim().length > 0)
  );
}

/** A PR as a number, `#n`, or a github.com pull URL — nothing else. */
const PR_SHAPE = /^(#?\d+|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+)$/;

/**
 * The ops-task rules, on top of the shared ones. What is checked here is what
 * a machine can check from the request alone: the repo is one the install
 * agreed to act for, the request says why, and every named thing is
 * well-formed. That `repo` is one the *session* is actually working on is not
 * checkable here — `repo` is text the container wrote — so the portal checks
 * it against the session's own record before anything is posted
 * (portal/lib/orchestrator-checks.ts, `acceptOrchestratorCheck`). Whether the task
 * itself is within bounds is not checkable by shape — that is the approver's
 * call first and the orchestrator run's judgment second.
 */
function validateOpsTask(
  payload: Record<string, unknown>,
  request: CheckRequest,
  config: OrchestratorCheckConfig
): CheckValidation {
  const refuse = (status: number, error: string): CheckValidation => ({ ok: false, status, error });

  if (payload.loggedInProfile !== undefined) {
    return refuse(400, `"loggedInProfile" belongs to headed-browser; an ops-task uses no browser profile.`);
  }
  const allowed = config["ops-task"].repos.map((r) => r.toLowerCase());
  if (!allowed.includes(request.repo.toLowerCase())) {
    return refuse(
      403,
      `${request.repo} is not on the ops-task allowlist (${config["ops-task"].repos.join(", ") || "empty"}). ` +
        `An ops-task acts with the install's real credentials and its result persists, so the repos it ` +
        `may do that for are listed in harness/orchestrator-checks.json; adding one is a reviewed change.`
    );
  }

  const why = text(payload.why);
  if (!why) {
    return refuse(
      400,
      `"why" is required for ops-task: what the task unblocks and why this session can't do it itself. ` +
        `The approver and the orchestrator both judge the task against it.`
    );
  }
  if (why.length > MAX_TEXT_LENGTH) {
    return refuse(400, `"why" is ${why.length} characters; keep it under ${MAX_TEXT_LENGTH}.`);
  }
  request.why = why;

  if (payload.pr !== undefined) {
    const pr = typeof payload.pr === "number" ? String(payload.pr) : text(payload.pr);
    if (!pr || !PR_SHAPE.test(pr)) {
      return refuse(
        400,
        `"pr", when given, is the pull request number or its github.com URL (got ${JSON.stringify(payload.pr)}).`
      );
    }
    const prRepo = pr.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
    if (prRepo && prRepo.toLowerCase() !== request.repo.toLowerCase()) {
      return refuse(
        400,
        `"pr" is a pull request on ${prRepo}, but the task is for ${request.repo}. An ops-task acts for one repo.`
      );
    }
    request.pr = pr;
  }

  if (payload.resources !== undefined) {
    if (!isNameList(payload.resources)) {
      return refuse(
        400,
        `"resources", when given, lists every resource the task will create or change, by name.`
      );
    }
    if (payload.resources.length > MAX_RESOURCES) {
      return refuse(400, `"resources" lists ${payload.resources.length}; a task touches at most ${MAX_RESOURCES}.`);
    }
    request.resources = payload.resources.map((r) => r.trim());
  }
  return { ok: true, request };
}
