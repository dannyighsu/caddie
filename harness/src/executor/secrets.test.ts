import { describe, it, expect, vi } from "vitest";
import {
  DENY_ALL_POLICY,
  declaredEnvRefs,
  hostOnlyRefs,
  loadSecretPolicy,
  provisionRunEnv,
  SECRET_POLICY_FILE,
  SECRET_POLICY_LOCAL_FILE,
  secretScope,
  type SecretPolicy,
} from "./secrets.js";
import * as fs from "fs/promises";

vi.mock("fs/promises");
const mockReadFile = vi.mocked(fs.readFile);

const policy: SecretPolicy = {
  exportable: { ANTHROPIC_API_KEY: "model credentials", GH_TOKEN: "git access" },
  conflicts: {},
  harnessProvided: ["HARNESS_ROOT", "CADDIE_WORKSPACE"],
};

describe("loadSecretPolicy", () => {
  it("reads the policy file", async () => {
    mockReadFile.mockImplementation(async () =>
      JSON.stringify({
        exportable: { ANTHROPIC_API_KEY: "model credentials" },
        harnessProvided: ["HARNESS_ROOT"],
      })
    );
    const loaded = await loadSecretPolicy("/harness");
    expect(loaded.exportable).toEqual({ ANTHROPIC_API_KEY: "model credentials" });
    expect(loaded.harnessProvided).toEqual(["HARNESS_ROOT"]);
  });

  it("ignores the commentary the file carries", async () => {
    mockReadFile.mockImplementation(async () =>
      JSON.stringify({ _comment: ["why this exists"], exportable: {} })
    );
    await expect(loadSecretPolicy("/harness")).resolves.toEqual({
      exportable: {},
      conflicts: {},
      harnessProvided: [],
    });
  });

  it("is deny-all when the file is missing", async () => {
    // The failure mode of a typo here must be "cloud runs can't start", never
    // "the install's credentials went to a container".
    mockReadFile.mockImplementation(async () => {
      throw new Error("ENOENT");
    });
    expect(await loadSecretPolicy("/harness")).toEqual(DENY_ALL_POLICY);
  });

  it("is deny-all when the file is malformed", async () => {
    mockReadFile.mockImplementation(async () => "{ not json");
    await expect(loadSecretPolicy("/harness")).resolves.toEqual(DENY_ALL_POLICY);
  });
});

describe("loadSecretPolicy with an install's own overlay", () => {
  /**
   * Serve the two policy files separately. Anything not named is ENOENT with
   * the `code` the real `readFile` sets, because "the overlay isn't there" and
   * "the overlay is unreadable" are deliberately different answers.
   */
  function onDisk(files: Partial<Record<string, unknown>>): void {
    mockReadFile.mockImplementation((async (path: string) => {
      for (const [name, content] of Object.entries(files)) {
        if (!path.endsWith(name)) continue;
        return typeof content === "string" ? content : JSON.stringify(content);
      }
      const err = new Error(`ENOENT: no such file, open '${path}'`);
      (err as NodeJS.ErrnoException).code = "ENOENT";
      throw err;
    }) as never);
  }

  const committed = {
    exportable: { CLAUDE_CODE_OAUTH_TOKEN: "the subscription a container can't inherit" },
    conflicts: { ANTHROPIC_API_KEY: "CLAUDE_CODE_OAUTH_TOKEN" },
    harnessProvided: ["HARNESS_ROOT"],
  };

  it("is the committed policy when the install has no overlay", async () => {
    onDisk({ [SECRET_POLICY_FILE]: committed });
    const policy = await loadSecretPolicy("/harness");
    expect(policy.exportable).toEqual(committed.exportable);
    expect(policy.conflicts).toEqual(committed.conflicts);
    expect(policy.harnessProvided).toEqual(["HARNESS_ROOT"]);
  });

  it("exports the install's own secret without touching the committed file", async () => {
    // The case this exists for: a secret no other install has heard of.
    onDisk({
      [SECRET_POLICY_FILE]: committed,
      [SECRET_POLICY_LOCAL_FILE]: {
        exportable: { VENDOR_CLI_TOKEN: "vendor CLI session a coding run needs" },
      },
    });
    const policy = await loadSecretPolicy("/harness");
    expect(secretScope("VENDOR_CLI_TOKEN", policy)).toBe("exportable");
    expect(secretScope("CLAUDE_CODE_OAUTH_TOKEN", policy)).toBe("exportable");
    const { env, withheld } = provisionRunEnv({
      executor: "ephemeral",
      secrets: { VENDOR_CLI_TOKEN: "tok-x", NOTION_INTERNAL_TOKEN: "ntn-x" },
      policy,
    });
    expect(env).toEqual({ VENDOR_CLI_TOKEN: "tok-x" });
    expect(withheld).toEqual(["NOTION_INTERNAL_TOKEN"]);
  });

  it("still keeps everything the install didn't name at home", async () => {
    onDisk({
      [SECRET_POLICY_FILE]: committed,
      [SECRET_POLICY_LOCAL_FILE]: { exportable: { VENDOR_CLI_TOKEN: "one integration" } },
    });
    const policy = await loadSecretPolicy("/harness");
    for (const name of ["NOTION_INTERNAL_TOKEN", "GOOGLE_CLIENT_SECRET", "SLACK_BOT_TOKEN"]) {
      expect(secretScope(name, policy), `${name} must stay host-only`).toBe("host");
    }
  });

  it("drops an entry with no stated reason rather than exporting it", async () => {
    // One line in a file is a low enough bar that the line can say why.
    onDisk({
      [SECRET_POLICY_FILE]: committed,
      [SECRET_POLICY_LOCAL_FILE]: {
        exportable: { QUIET_TOKEN: "   ", TYPED_WRONG: 1, FINE: "says what it's for" },
      },
    });
    const policy = await loadSecretPolicy("/harness");
    expect(secretScope("QUIET_TOKEN", policy)).toBe("host");
    expect(secretScope("TYPED_WRONG", policy)).toBe("host");
    expect(secretScope("FINE", policy)).toBe("exportable");
  });

  it("lets the install add a conflict, and restate a committed reason", async () => {
    onDisk({
      [SECRET_POLICY_FILE]: committed,
      [SECRET_POLICY_LOCAL_FILE]: {
        exportable: { CLAUDE_CODE_OAUTH_TOKEN: "this install's own wording" },
        conflicts: { VENDOR_STAGING_TOKEN: "VENDOR_CLI_TOKEN" },
      },
    });
    const policy = await loadSecretPolicy("/harness");
    expect(policy.exportable.CLAUDE_CODE_OAUTH_TOKEN).toBe("this install's own wording");
    expect(policy.conflicts).toEqual({
      ANTHROPIC_API_KEY: "CLAUDE_CODE_OAUTH_TOKEN",
      VENDOR_STAGING_TOKEN: "VENDOR_CLI_TOKEN",
    });
  });

  it("ignores harnessProvided from the overlay — that's an export with no reason", async () => {
    // `secretScope` treats a harness-provided name as exportable, so this
    // would otherwise be a way to ship a secret without saying why.
    onDisk({
      [SECRET_POLICY_FILE]: committed,
      [SECRET_POLICY_LOCAL_FILE]: { harnessProvided: ["NOTION_INTERNAL_TOKEN"] },
    });
    const policy = await loadSecretPolicy("/harness");
    expect(policy.harnessProvided).toEqual(["HARNESS_ROOT"]);
    expect(secretScope("NOTION_INTERNAL_TOKEN", policy)).toBe("host");
  });

  it("is deny-all when the overlay exists but is malformed", async () => {
    // Not a fallback to the committed policy: that would leave the install's
    // own secret silently unexported while every cloud run kept working.
    onDisk({ [SECRET_POLICY_FILE]: committed, [SECRET_POLICY_LOCAL_FILE]: "{ not json" });
    await expect(loadSecretPolicy("/harness")).resolves.toEqual(DENY_ALL_POLICY);
  });

  it("is deny-all when the overlay is there but can't be read", async () => {
    mockReadFile.mockImplementation((async (path: string) => {
      if (path.endsWith(SECRET_POLICY_FILE)) return JSON.stringify(committed);
      const err = new Error("EACCES: permission denied");
      (err as NodeJS.ErrnoException).code = "EACCES";
      throw err;
    }) as never);
    await expect(loadSecretPolicy("/harness")).resolves.toEqual(DENY_ALL_POLICY);
  });
});

describe("secretScope", () => {
  it("classifies listed, harness-provided and unlisted names", () => {
    expect(secretScope("ANTHROPIC_API_KEY", policy)).toBe("exportable");
    expect(secretScope("HARNESS_ROOT", policy)).toBe("harness");
    expect(secretScope("NOTION_INTERNAL_TOKEN", policy)).toBe("host");
  });

  it("defaults an unknown name to host-only", () => {
    expect(secretScope("SOME_NEW_TOKEN", DENY_ALL_POLICY)).toBe("host");
  });
});

describe("provisionRunEnv", () => {
  const secrets = {
    ANTHROPIC_API_KEY: "sk-ant-x",
    NOTION_INTERNAL_TOKEN: "ntn-x",
    AWS_SECRET_ACCESS_KEY: "aws-x",
  };

  it("gives a persistent run everything — it's already on that machine", () => {
    const { env, withheld } = provisionRunEnv({ executor: "persistent", secrets, policy });
    expect(env).toEqual(secrets);
    expect(withheld).toEqual([]);
  });

  it("gives an ephemeral run only what the policy names", () => {
    const { env, withheld } = provisionRunEnv({ executor: "ephemeral", secrets, policy });
    expect(env).toEqual({ ANTHROPIC_API_KEY: "sk-ant-x" });
    expect(withheld).toEqual(["AWS_SECRET_ACCESS_KEY", "NOTION_INTERNAL_TOKEN"]);
  });

  it("sends nothing of the install's under a deny-all policy", () => {
    const { env, withheld } = provisionRunEnv({
      executor: "ephemeral",
      secrets,
      policy: DENY_ALL_POLICY,
    });
    expect(env).toEqual({});
    expect(withheld).toHaveLength(3);
  });

  it("always provisions per-run values — they aren't install secrets", () => {
    const { env } = provisionRunEnv({
      executor: "ephemeral",
      secrets,
      policy: DENY_ALL_POLICY,
      perRun: { GH_TOKEN: "ghs-short-lived" },
    });
    expect(env).toEqual({ GH_TOKEN: "ghs-short-lived" });
  });

  it("lets a per-run value win over an install secret of the same name", () => {
    const { env } = provisionRunEnv({
      executor: "ephemeral",
      secrets: { GH_TOKEN: "long-lived-pat" },
      policy,
      perRun: { GH_TOKEN: "ghs-short-lived" },
    });
    expect(env.GH_TOKEN).toBe("ghs-short-lived");
  });

  describe("conflicts", () => {
    // The real case: Claude Code uses ANTHROPIC_API_KEY whenever it is set, so
    // a run handed both credentials bills the API while the install believes
    // its subscription is paying.
    const modelCreds: SecretPolicy = {
      exportable: {
        ANTHROPIC_API_KEY: "api billing",
        CLAUDE_CODE_OAUTH_TOKEN: "the subscription",
      },
      conflicts: { ANTHROPIC_API_KEY: "CLAUDE_CODE_OAUTH_TOKEN" },
      harnessProvided: [],
    };

    it("withholds the loser when both are present, and says so", () => {
      const { env, withheld } = provisionRunEnv({
        executor: "ephemeral",
        secrets: { ANTHROPIC_API_KEY: "sk-ant-x", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-x" },
        policy: modelCreds,
      });
      expect(env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-x" });
      expect(withheld).toEqual(["ANTHROPIC_API_KEY"]);
    });

    it("leaves the loser alone when the winner isn't there", () => {
      const { env, withheld } = provisionRunEnv({
        executor: "ephemeral",
        secrets: { ANTHROPIC_API_KEY: "sk-ant-x" },
        policy: modelCreds,
      });
      expect(env).toEqual({ ANTHROPIC_API_KEY: "sk-ant-x" });
      expect(withheld).toEqual([]);
    });

    it("resolves against per-run values too", () => {
      const { env } = provisionRunEnv({
        executor: "ephemeral",
        secrets: { ANTHROPIC_API_KEY: "sk-ant-x" },
        policy: modelCreds,
        perRun: { CLAUDE_CODE_OAUTH_TOKEN: "brokered" },
      });
      expect(env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "brokered" });
    });

    it("does not apply to a persistent run — nothing is being shipped", () => {
      const secrets = { ANTHROPIC_API_KEY: "sk-ant-x", CLAUDE_CODE_OAUTH_TOKEN: "oat" };
      const { env } = provisionRunEnv({ executor: "persistent", secrets, policy: modelCreds });
      expect(env).toEqual(secrets);
    });
  });
});

describe("declaredEnvRefs / hostOnlyRefs", () => {
  const notion = {
    name: "notion",
    server: {
      command: "bunx",
      args: ["@notionhq/notion-mcp-server"],
      env: { NOTION_TOKEN: "${NOTION_INTERNAL_TOKEN}" },
    },
  };

  it("finds references anywhere in a declaration", () => {
    expect(declaredEnvRefs(notion)).toEqual(["NOTION_INTERNAL_TOKEN"]);
    expect(
      declaredEnvRefs({ server: { command: "${HARNESS_ROOT}/x", args: ["${A}", "${B}"] } }).sort()
    ).toEqual(["A", "B", "HARNESS_ROOT"]);
  });

  it("finds none in a declaration that references nothing", () => {
    expect(declaredEnvRefs({ name: "web-search", server: { command: "bunx", args: ["fetch-mcp"] } }))
      .toEqual([]);
  });

  it("reports the install's own credentials as host-only", () => {
    expect(hostOnlyRefs(notion, policy)).toEqual(["NOTION_INTERNAL_TOKEN"]);
  });

  it("doesn't count harness-provided paths as credentials", () => {
    const reply = {
      name: "reply",
      server: { command: "node", args: ["${HARNESS_ROOT}/tools/reply-mcp.mjs"] },
    };
    expect(hostOnlyRefs(reply, policy)).toEqual([]);
  });

  it("doesn't count an exportable credential as host-only", () => {
    expect(hostOnlyRefs({ env: { KEY: "${ANTHROPIC_API_KEY}" } }, policy)).toEqual([]);
  });
});
