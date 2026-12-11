/**
 * `CaddieRunner`'s outbound handlers have to reach the library's registry.
 *
 * `@cloudflare/containers` keeps `outboundByHost` behind a static accessor on
 * `Container`: the setter files the handlers under the class's name, and
 * `ContainerProxy` looks them up there when it gets an intercepted request.
 * Declaring `static outboundByHost = {…}` as a class field *defines* an own
 * property instead, which hides the setter. The hosts are still intercepted,
 * because the per-host list is read through the own property, but the
 * registry is empty, so `ContainerProxy` finds no handler and passes the
 * request to the internet, where a made-up `*.internal` name answers 530.
 * That broke preview registration and the dev-env snapshot cache, silently,
 * and would break lane state saves the same way.
 *
 * The mock below reproduces the library's accessor exactly, so this fails on
 * the class-field form and passes on assignment.
 */

import { describe, expect, it, vi } from "vitest";

const registry = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("@cloudflare/containers", () => {
  class Container {
    static get outboundByHost(): Record<string, unknown> | undefined {
      return registry.get(this.name);
    }
    static set outboundByHost(handlers: Record<string, unknown> | undefined) {
      registry.set(this.name, handlers ?? {});
    }
  }
  return { Container, ContainerProxy: class {}, getContainer: () => undefined };
});

describe("CaddieRunner outbound handlers", () => {
  it("are registered with the library, not shadowed by an own property", async () => {
    const { CaddieRunner } = await import("./index");
    expect(Object.hasOwn(CaddieRunner, "outboundByHost")).toBe(false);
    expect(Object.keys(registry.get("CaddieRunner") ?? {}).sort()).toEqual([
      "dev-env-cache.internal",
      "lane-state.internal",
      "pr-shots.internal",
      "preview.internal",
    ]);
  });
});
