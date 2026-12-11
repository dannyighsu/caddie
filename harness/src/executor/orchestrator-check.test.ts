import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  CHECK_KINDS,
  isPreviewResourceName,
  loadOrchestratorCheckConfig,
  needsApproval,
  validateCheckRequest,
  type OrchestratorCheckConfig,
} from "./orchestrator-check.js";

const config: OrchestratorCheckConfig = {
  "deploy-verify": {
    repos: ["dannyighsu/caddie", "MatildaAI/matilda"],
    resourceNamePatterns: ["*-preview-test"],
  },
  "headed-browser": {},
  "ops-task": { repos: ["dannyighsu/caddie"] },
};

const base = {
  repo: "MatildaAI/matilda",
  branch: "feature/x",
  check: "Open the settings page.",
  passCriteria: "The toggle renders.",
  failCriteria: "It doesn't.",
};

function refusal(payload: Record<string, unknown>) {
  const result = validateCheckRequest(payload, config);
  if (result.ok) throw new Error(`accepted ${JSON.stringify(payload)}`);
  return result;
}

describe("the closed set of kinds", () => {
  it("is exactly headed-browser, deploy-verify and ops-task", () => {
    // Only ops-task may leave something running, and it is always approved.
    expect(CHECK_KINDS).toEqual(["headed-browser", "deploy-verify", "ops-task"]);
  });

  it("refuses an unknown or missing kind with a reason", () => {
    for (const kind of ["deploy", "shell", undefined, 3]) {
      const r = refusal({ ...base, kind });
      expect(r.status).toBe(400);
      expect(r.error).toContain("Unknown check kind");
    }
  });
});

describe("what every request must carry", () => {
  it("requires the branch, what to check, and both criteria", () => {
    for (const missing of ["repo", "branch", "check", "passCriteria", "failCriteria"]) {
      const payload: Record<string, unknown> = { ...base, kind: "headed-browser" };
      delete payload[missing];
      expect(refusal(payload).status, missing).toBe(400);
    }
  });

  it("refuses a branch a shell would read as something else", () => {
    for (const branch of ["--upload-pack=x", "a;rm -rf /", "a b", "$(x)"]) {
      expect(refusal({ ...base, kind: "headed-browser", branch }).status, branch).toBe(400);
    }
  });

  it("caps the text a request can put in front of a person and a prompt", () => {
    const r = refusal({ ...base, kind: "headed-browser", check: "x".repeat(5000) });
    expect(r.error).toContain('"check"');
  });

  it("accepts a plain headed-browser check and keeps only the canonical fields", () => {
    const result = validateCheckRequest(
      { ...base, kind: "headed-browser", slackChannel: "C-X", extra: 1 },
      config
    );
    expect(result).toEqual({ ok: true, request: { ...base, kind: "headed-browser" } });
  });
});

describe("deploy-verify guardrails", () => {
  const deploy = {
    ...base,
    kind: "deploy-verify",
    repo: "dannyighsu/caddie",
    resources: ["mat-179-preview-test"],
    command: "node containers/worker/scripts/verify-preview.mjs",
  };

  it("accepts an allowlisted repo creating preview-named resources", () => {
    const result = validateCheckRequest(deploy, config);
    expect(result.ok).toBe(true);
  });

  it("compares the allowlist case-insensitively", () => {
    expect(validateCheckRequest({ ...deploy, repo: "matildaai/MATILDA" }, config).ok).toBe(true);
  });

  it("refuses a repo that is not on the allowlist", () => {
    const r = refusal({ ...deploy, repo: "MatildaAI/library" });
    expect(r.status).toBe(403);
    expect(r.error).toContain("allowlist");
  });

  it("requires the resources it will create to be named", () => {
    for (const resources of [undefined, [], [""], "x-preview-test"]) {
      expect(refusal({ ...deploy, resources }).status).toBe(400);
    }
  });

  it("refuses any resource that isn't preview/test-named", () => {
    const r = refusal({ ...deploy, resources: ["fine-preview-test", "caddie-artifacts"] });
    expect(r.status).toBe(403);
    expect(r.error).toContain("caddie-artifacts");
    expect(r.error).not.toContain("fine-preview-test,");
  });

  it("has no use for a browser profile", () => {
    expect(refusal({ ...deploy, loggedInProfile: true }).status).toBe(400);
  });
});

describe("ops-task guardrails", () => {
  const ops = {
    ...base,
    kind: "ops-task",
    repo: "dannyighsu/caddie",
    branch: "pr-shots-bucket",
    check: "Create the R2 bucket caddie-pr-shots and deploy caddie-runner.",
    passCriteria: "`wrangler r2 bucket list` shows caddie-pr-shots.",
    failCriteria: "The bucket is missing or the deploy errors.",
    why: "PR #113 stores screenshots in it; this container has no Cloudflare credentials.",
  };

  it("accepts an allowlisted repo with a reason, and production names", () => {
    const payload = {
      ...ops,
      pr: "113",
      command: "wrangler r2 bucket create caddie-pr-shots",
      resources: ["caddie-pr-shots", "caddie-runner"],
    };
    const result = validateCheckRequest(payload, config);
    expect(result).toEqual({ ok: true, request: payload });
  });

  it("accepts a PR as a number, #n or a github.com pull URL, and nothing else", () => {
    for (const pr of [113, "#113", "https://github.com/dannyighsu/caddie/pull/113"]) {
      const result = validateCheckRequest({ ...ops, pr }, config);
      expect(result.ok, String(pr)).toBe(true);
    }
    for (const pr of ["https://evil.example/pull/1", "113; rm", "", true]) {
      expect(refusal({ ...ops, pr }).status, String(pr)).toBe(400);
    }
  });

  it("refuses a PR URL on a different repo from the task's", () => {
    const r = refusal({ ...ops, pr: "https://github.com/someone/else/pull/1" });
    expect(r.status).toBe(400);
    expect(r.error).toContain("someone/else");
    // Case-insensitive, as GitHub is.
    expect(
      validateCheckRequest({ ...ops, pr: "https://github.com/DannyIghsu/Caddie/pull/113" }, config).ok
    ).toBe(true);
  });

  it("requires a reason", () => {
    const { why: _why, ...noWhy } = ops;
    expect(refusal(noWhy).error).toContain('"why"');
    expect(refusal({ ...ops, why: "  " }).error).toContain('"why"');
    expect(refusal({ ...ops, why: "x".repeat(5000) }).error).toContain('"why"');
  });

  it("still requires what to do and how to verify it", () => {
    for (const missing of ["check", "passCriteria", "failCriteria"]) {
      const payload: Record<string, unknown> = { ...ops };
      delete payload[missing];
      expect(refusal(payload).status, missing).toBe(400);
    }
  });

  it("refuses a repo that is not on its own allowlist", () => {
    // On the deploy-verify list, not the ops-task one: the lists are separate.
    const r = refusal({ ...ops, repo: "MatildaAI/matilda" });
    expect(r.status).toBe(403);
    expect(r.error).toContain("ops-task allowlist");
  });

  it("checks named resources are well-formed but not that they are previews", () => {
    expect(refusal({ ...ops, resources: [] }).status).toBe(400);
    expect(refusal({ ...ops, resources: ["ok", ""] }).status).toBe(400);
    expect(refusal({ ...ops, resources: Array(21).fill("x") }).status).toBe(400);
    expect(validateCheckRequest({ ...ops, resources: ["prod-worker"] }, config).ok).toBe(true);
  });

  it("has no use for a browser profile", () => {
    expect(refusal({ ...ops, loggedInProfile: false }).error).toContain("loggedInProfile");
  });

  it("keeps why and pr to itself", () => {
    expect(refusal({ ...base, kind: "headed-browser", why: "x" }).error).toContain('"why"');
    expect(
      refusal({ ...base, kind: "deploy-verify", resources: ["a-preview-test"], pr: "1" }).error
    ).toContain('"pr"');
  });
});

describe("preview resource names", () => {
  const patterns = ["*-preview-test"];

  it("matches the pattern and nothing wider", () => {
    expect(isPreviewResourceName("pr-100-preview-test", patterns)).toBe(true);
    expect(isPreviewResourceName("-preview-test", patterns)).toBe(false);
    expect(isPreviewResourceName("pr-100-preview-test-2", patterns)).toBe(false);
    expect(isPreviewResourceName("a.b-preview-test", patterns)).toBe(false);
    expect(isPreviewResourceName("a/b-preview-test", patterns)).toBe(false);
    expect(isPreviewResourceName("PR-preview-test", patterns)).toBe(false);
  });

  it("never matches a production name, whatever the pattern says", () => {
    for (const name of ["prod-preview-test", "x-production-preview-test", "main-preview-test"]) {
      expect(isPreviewResourceName(name, ["*"]), name).toBe(false);
      expect(isPreviewResourceName(name, patterns), name).toBe(false);
    }
  });
});

describe("approval", () => {
  it("always gates deploy-verify", () => {
    expect(
      needsApproval({ ...base, kind: "deploy-verify", resources: ["a-preview-test"] })
    ).toBe(true);
  });

  it("always gates ops-task, with or without a command", () => {
    expect(needsApproval({ ...base, kind: "ops-task", why: "x" })).toBe(true);
    expect(needsApproval({ ...base, kind: "ops-task", why: "x", command: "wrangler deploy" })).toBe(true);
  });

  it("gates a headed-browser check only when it uses the logged-in profile or runs repo code", () => {
    expect(needsApproval({ ...base, kind: "headed-browser" })).toBe(false);
    expect(needsApproval({ ...base, kind: "headed-browser", loggedInProfile: true })).toBe(true);
    expect(needsApproval({ ...base, kind: "headed-browser", command: "pnpm dev" })).toBe(true);
  });
});

describe("the config file", () => {
  it("loads the shipped one", () => {
    const shipped = loadOrchestratorCheckConfig();
    expect(shipped["deploy-verify"].resourceNamePatterns.length).toBeGreaterThan(0);
    expect(shipped["ops-task"].repos.length).toBeGreaterThan(0);
  });

  it("refuses a config with no ops-task allowlist rather than allowing every repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "checks-"));
    const path = join(dir, "orchestrator-checks.json");
    writeFileSync(
      path,
      JSON.stringify({ "deploy-verify": { repos: ["a/b"], resourceNamePatterns: ["*-preview-test"] } })
    );
    expect(() => loadOrchestratorCheckConfig(path)).toThrow(/ops-task/);
  });

  it("refuses a config with no resource patterns rather than allowing everything", () => {
    const dir = mkdtempSync(join(tmpdir(), "checks-"));
    const path = join(dir, "orchestrator-checks.json");
    writeFileSync(path, JSON.stringify({ "deploy-verify": { repos: ["a/b"], resourceNamePatterns: [] } }));
    expect(() => loadOrchestratorCheckConfig(path)).toThrow(/resourceNamePatterns/);
  });
});
