import { describe, it, expect } from "vitest";
import {
  bashRule,
  commandPolicyFor,
  parseBashRule,
  CREDENTIAL_DENY,
  INFRA_MUTATION,
  INFRA_READ,
} from "./command-policy.js";

describe("bashRule / parseBashRule", () => {
  it("round-trips a command prefix", () => {
    expect(bashRule("tofu apply")).toBe("Bash(tofu apply:*)");
    expect(parseBashRule("Bash(tofu apply:*)")).toBe("tofu apply");
  });

  it("returns null for a rule that names a tool rather than a command", () => {
    expect(parseBashRule("Read")).toBeNull();
    expect(parseBashRule("mcp__linear")).toBeNull();
  });
});

describe("commandPolicyFor", () => {
  it("runs in auto mode on both grants", () => {
    expect(commandPolicyFor("admin").mode).toBe("auto");
    expect(commandPolicyFor("user").mode).toBe("auto");
  });

  it("denies credential minting on every grant", () => {
    for (const grant of ["admin", "user"] as const) {
      const { deny } = commandPolicyFor(grant);
      for (const rule of CREDENTIAL_DENY) expect(deny).toContain(rule);
      expect(deny).toContain(bashRule("aws iam create-access-key"));
    }
  });

  it("never puts a credential-minting command in allow or ask", () => {
    for (const grant of ["admin", "user"] as const) {
      const { allow, ask } = commandPolicyFor(grant);
      for (const rule of CREDENTIAL_DENY) {
        expect(allow).not.toContain(rule);
        expect(ask).not.toContain(rule);
      }
    }
  });

  it("lets admin plan unprompted and escalates apply", () => {
    const { allow, ask, deny } = commandPolicyFor("admin");
    expect(allow).toContain(bashRule("tofu plan"));
    expect(ask).toContain(bashRule("tofu apply"));
    expect(deny).not.toContain(bashRule("tofu apply"));
  });

  it("gives user no infrastructure write at all", () => {
    const { allow, ask, deny } = commandPolicyFor("user");
    for (const rule of INFRA_MUTATION) {
      expect(deny).toContain(rule);
      expect(allow).not.toContain(rule);
      expect(ask).not.toContain(rule);
    }
    // A plan is escalated rather than refused — it changes nothing.
    for (const rule of INFRA_READ) expect(ask).toContain(rule);
  });

  it("replays this session's approvals as allow rules", () => {
    const { allow } = commandPolicyFor("admin", [bashRule("tofu apply")]);
    expect(allow).toContain(bashRule("tofu apply"));
  });

  it("lifts an approved command out of ask, since ask outranks allow", () => {
    // Verified against CLI 2.1.325: a command in both lists still escalates,
    // so adding the approval to `allow` without removing it from `ask` would
    // leave the loop stuck re-asking forever.
    const { ask } = commandPolicyFor("admin", [bashRule("tofu apply")]);
    expect(ask).not.toContain(bashRule("tofu apply"));
    expect(ask).toContain(bashRule("tofu destroy"));
  });

  it("does not let an approval promote a user run past its grant", () => {
    // deny outranks allow in both runtimes, so the rule staying in deny is the
    // guarantee: a human answering "yes" on a thread cannot widen the grant.
    const { deny } = commandPolicyFor("user", [bashRule("tofu apply")]);
    expect(deny).toContain(bashRule("tofu apply"));
  });

  it("does not let an approval unlock a credential-minting command", () => {
    const approved = bashRule("aws iam create-access-key");
    const { deny } = commandPolicyFor("admin", [approved]);
    expect(deny).toContain(approved);
  });
});
