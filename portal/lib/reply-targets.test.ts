import { test, describe, beforeEach } from "node:test";
import assert from "node:assert";
import {
  recordReplyTarget,
  freshestReplyTarget,
  clearReplyTargets,
} from "./reply-targets.ts";
import type { ReplyTarget } from "./messaging.ts";

const first: ReplyTarget = {
  channel: "email",
  externalId: "email:thread-1",
  email: { messageId: "msg-1" },
};
const second: ReplyTarget = {
  channel: "email",
  externalId: "email:thread-1",
  email: { messageId: "msg-2" },
};

describe("reply targets", () => {
  beforeEach(() => clearReplyTargets());

  test("a reply answers the newest message in the conversation", () => {
    recordReplyTarget(first);
    recordReplyTarget(second);
    // The run was spawned for msg-1 and still carries it in its environment.
    assert.deepEqual(freshestReplyTarget(first), second);
  });

  test("falls back to the caller's own handle when nothing newer is known", () => {
    assert.deepEqual(freshestReplyTarget(first), first);
  });

  test("keeps conversations apart", () => {
    recordReplyTarget(second);
    const other: ReplyTarget = {
      channel: "email",
      externalId: "email:thread-2",
      email: { messageId: "other" },
    };
    assert.deepEqual(freshestReplyTarget(other), other);
  });

  test("never crosses channels", () => {
    recordReplyTarget(second);
    // A same-conversation record for a different channel is not a newer
    // version of this handle, and using it would deliver somewhere else.
    const slack: ReplyTarget = {
      channel: "slack",
      externalId: "email:thread-1",
      slack: { channel: "C1", threadTs: "1.0" },
    };
    assert.deepEqual(freshestReplyTarget(slack), slack);
  });

  test("ignores a target with no conversation", () => {
    recordReplyTarget(undefined);
    assert.deepEqual(freshestReplyTarget(first), first);
  });
});
