import type { ActorMap } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import {
  HISTORY_ACTORS,
  PAUSE_ACTORS,
  RECORD_ACTORS,
  type ActorSpec,
} from "../../src/stores/actors/actor-specs.js";

/**
 * agbossjs/agboss#1471: how each of the six actor-bearing collections' documents are rewritten for one actor, on values by
 * hand (no server): the JSON texts and the fields the core's walkers name change, nothing else does, and `actorIds` says
 * which ids the document names afterwards.
 */
const MAP: ActorMap = {
  id: (id) => (id === "alice" ? "anon:1" : id),
  org: (org, actorId) => (actorId === "alice" ? "anon-org:1" : org),
};

const specOf = (name: string): ActorSpec => {
  const found = [...PAUSE_ACTORS, ...HISTORY_ACTORS, ...RECORD_ACTORS].find(
    (spec) => spec.collection === name,
  );
  if (found === undefined) throw new Error(`no spec ${name}`);
  return found;
};

describe("a pause document", () => {
  it("rewrites the record's assignees and trail, the closing's answer and the assignees field, and re-indexes", () => {
    const record = JSON.stringify({
      assignees: ["alice", "bob"],
      trail: [{ action: "opened", assignees: ["alice"] }],
      note: "alice stays in free text",
    });
    const closing = JSON.stringify({
      status: "resolved",
      answer: { actor: { id: "alice", orgId: "acme" } },
    });

    const { set, ids } = specOf("agboss_pauses").rewrite(
      { record, closing, assignees: ["alice", "bob"], actorIds: ["alice", "bob"] },
      MAP,
    );

    expect(JSON.parse(String(set.record))).toEqual({
      assignees: ["anon:1", "bob"],
      trail: [{ action: "opened", assignees: ["anon:1"] }],
      note: "alice stays in free text",
    });
    expect(JSON.parse(String(set.closing))).toEqual({
      status: "resolved",
      answer: { actor: { id: "anon:1", orgId: "anon-org:1" } },
    });
    expect(set.assignees).toEqual(["anon:1", "bob"]);
    expect([...ids].sort()).toEqual(["anon:1", "bob"]);
    expect(set.actorIds).toEqual(ids);
  });

  it("changes nothing in a pause that names nobody else, and sets no actorIds that are the same", () => {
    const record = JSON.stringify({ assignees: ["bob"], trail: [] });

    const { set } = specOf("agboss_pauses").rewrite(
      { record, closing: null, assignees: ["bob"], actorIds: ["bob"] },
      MAP,
    );

    expect(set).toEqual({});
  });
});

describe("a mailbox", () => {
  it("rewrites the actors of its notices and leaves its recipient (a channel or a listener, no person)", () => {
    const { set } = specOf("agboss_pause_notices").rewrite(
      {
        recipient: "channel:alice-channel",
        notices: [{ kind: "timeout-changed", actor: { id: "alice" }, assignees: ["alice"] }],
        actorIds: ["alice"],
      },
      MAP,
    );

    expect(set.recipient).toBeUndefined();
    expect(set.notices).toEqual([
      { kind: "timeout-changed", actor: { id: "anon:1" }, assignees: ["anon:1"] },
    ]);
    expect(set.actorIds).toEqual(["anon:1"]);
  });
});

describe("the other four collections", () => {
  it("a thread status transition's actor", () => {
    expect(specOf("agboss_thread_status_transitions").rewrite({ actor: "alice" }, MAP)).toEqual({
      set: { actor: "anon:1", actorIds: ["anon:1"] },
      ids: ["anon:1"],
    });
    expect(specOf("agboss_thread_status_transitions").rewrite({}, MAP)).toEqual({
      set: {},
      ids: [],
    });
  });

  it("a paused run, an answer record and a history record: their JSON text", () => {
    const run = JSON.stringify({ pending: [{ assignees: ["alice"], trail: [] }] });
    const answer = JSON.stringify({ actor: { id: "alice" }, assignees: ["alice"], trail: [] });
    const history = JSON.stringify({ pauses: [{ actor: { id: "alice" } }], children: [] });

    expect(
      JSON.parse(String(specOf("agboss_paused_executions").rewrite({ run }, MAP).set.run)),
    ).toEqual({
      pending: [{ assignees: ["anon:1"], trail: [] }],
    });
    expect(
      JSON.parse(
        String(specOf("agboss_pause_answers").rewrite({ record: answer }, MAP).set.record),
      ),
    ).toEqual({ actor: { id: "anon:1" }, assignees: ["anon:1"], trail: [] });
    expect(
      JSON.parse(
        String(specOf("agboss_execution_history").rewrite({ record: history }, MAP).set.record),
      ),
    ).toEqual({ pauses: [{ actor: { id: "anon:1" } }], children: [] });
  });
});
