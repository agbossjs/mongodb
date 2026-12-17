/**
 * agbossjs/agboss#1471, decision 118 (no server): where an actor's identity sits in the six actor-bearing collections of
 * MongoDB — per collection, what a stored document becomes under an actor map (only the fields that changed) and the ids it
 * names afterwards, which its `actorIds` follows when they differ.
 */
import type { ActorMap } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import {
  HISTORY_ACTORS,
  PAUSE_ACTORS,
  RECORD_ACTORS,
  type ActorSpec,
} from "../../src/stores/actors/actor-specs.js";

const MAP: ActorMap = {
  id: (id) => (id === "alice" ? "anon" : id),
  org: (org, actorId) => (actorId === "alice" ? "org-anon" : org),
};
const KEEP: ActorMap = { id: (id) => id, org: (org) => org };

const specOf = (specs: readonly ActorSpec[], collection: string): ActorSpec => {
  const found = specs.find((spec) => spec.collection === collection);
  if (found === undefined) throw new Error(`no spec for ${collection}`);
  return found;
};
const pauses = specOf(PAUSE_ACTORS, Collections.Pauses);
const notices = specOf(PAUSE_ACTORS, Collections.PauseNotices);
const runs = specOf(PAUSE_ACTORS, Collections.PausedExecutions);
const answers = specOf(RECORD_ACTORS, Collections.PauseAnswers);
const transitions = specOf(RECORD_ACTORS, Collections.ThreadStatusTransitions);
const history = specOf(HISTORY_ACTORS, Collections.ExecutionHistory);
const text = (value: unknown): string => JSON.stringify(value);

describe("the specs list the collections of each store", () => {
  it("the pause store's three, the record store's two and the history store's one", () => {
    expect(PAUSE_ACTORS.map((spec) => spec.collection)).toStrictEqual([
      Collections.Pauses,
      Collections.PauseNotices,
      Collections.PausedExecutions,
    ]);
    expect(RECORD_ACTORS.map((spec) => spec.collection)).toStrictEqual([
      Collections.PauseAnswers,
      Collections.ThreadStatusTransitions,
    ]);
    expect(HISTORY_ACTORS.map((spec) => spec.collection)).toStrictEqual([
      Collections.ExecutionHistory,
    ]);
  });
});

describe("a pause", () => {
  const record = {
    assignees: ["alice", "bob"],
    trail: [{ actor: { id: "alice" }, assignees: ["bob"] }],
  };
  const closing = { answer: { actor: { id: "alice", orgId: "o" }, value: 1 }, note: "n" };
  const answered = { answer: { actor: { id: "carol" } } };

  it("rewrites its record, its closing answer and its assignees, and names the ids it holds now", () => {
    const done = pauses.rewrite(
      {
        record: text(record),
        closing: text(closing),
        assignees: ["alice", "bob"],
        actorIds: ["alice", "bob"],
      },
      MAP,
    );

    expect(done.set).toStrictEqual({
      record: text({
        assignees: ["anon", "bob"],
        trail: [{ actor: { id: "anon" }, assignees: ["bob"] }],
      }),
      closing: text({ answer: { actor: { id: "anon", orgId: "org-anon" }, value: 1 }, note: "n" }),
      assignees: ["anon", "bob"],
      actorIds: ["anon", "bob"],
    });
    expect(done.ids).toStrictEqual(["anon", "bob"]);
  });

  it("changes nothing under a map that keeps every identity, nor the ids already named", () => {
    const done = pauses.rewrite(
      {
        record: text(record),
        closing: text(closing),
        assignees: ["alice", "bob"],
        actorIds: ["bob", "alice"],
      },
      KEEP,
    );

    expect(done.set).toStrictEqual({});
    expect(done.ids).toStrictEqual(["alice", "bob"]);
  });

  it("names its ids when the document names none yet, and when the sets differ at the same size", () => {
    const base = { record: text({ assignees: ["bob"] }) };

    expect(pauses.rewrite(base, KEEP).set).toStrictEqual({ actorIds: ["bob"] });
    expect(pauses.rewrite({ ...base, actorIds: ["carol"] }, KEEP).set).toStrictEqual({
      actorIds: ["bob"],
    });
    expect(pauses.rewrite({ ...base, actorIds: ["bob", "carol"] }, KEEP).set).toStrictEqual({
      actorIds: ["bob"],
    });
    expect(pauses.rewrite({ ...base, actorIds: "bob" }, KEEP).set).toStrictEqual({
      actorIds: ["bob"],
    });
  });

  it("skips a record, a closing and assignees it has not: no ids, no change", () => {
    expect(pauses.rewrite({}, MAP)).toStrictEqual({ set: {}, ids: [] });
    expect(pauses.rewrite({ record: "", closing: "", assignees: "x" }, MAP)).toStrictEqual({
      set: {},
      ids: [],
    });
  });

  it("takes a closing with no answer as it is", () => {
    const done = pauses.rewrite({ closing: '{ "reason": "stop" }', actorIds: [] }, MAP);

    expect(done).toStrictEqual({ set: {}, ids: [] });
  });

  it("names the ids of its closing answer and of its assignees field beside its record's, in that order", () => {
    const done = pauses.rewrite(
      {
        record: text({ assignees: ["bob"] }),
        closing: text(answered),
        assignees: ["dave"],
        actorIds: ["bob", "carol", "dave"],
      },
      KEEP,
    );

    expect(done.ids).toStrictEqual(["bob", "carol", "dave"]);
    expect(done.set).toStrictEqual({});
  });

  it("refuses a record or a closing that is no JSON, naming which", () => {
    expect(() => pauses.rewrite({ record: "{nope" }, MAP)).toThrow(/stored record/u);
    expect(() => pauses.rewrite({ closing: "{nope" }, MAP)).toThrow(/pause closing/u);
  });

  it("changes only the fields that changed: an unchanged closing and unchanged assignees are not set", () => {
    const done = pauses.rewrite(
      {
        record: text({ assignees: ["alice"] }),
        closing: text({ answer: { actor: { id: "bob" } } }),
        assignees: ["bob"],
        actorIds: ["anon", "bob"],
      },
      MAP,
    );

    expect(Object.keys(done.set)).toStrictEqual(["record"]);
  });
});

describe("a mailbox of notices", () => {
  it("rewrites the notices that name an actor and the ids it holds now", () => {
    const list = [
      { actor: { id: "alice" }, assignees: ["alice"], previousAssignees: ["bob"] },
      { actor: { id: "bob" } },
    ];

    const done = notices.rewrite({ notices: list, actorIds: ["alice", "bob"] }, MAP);

    expect(done.set).toStrictEqual({
      notices: [
        { actor: { id: "anon" }, assignees: ["anon"], previousAssignees: ["bob"] },
        { actor: { id: "bob" } },
      ],
      actorIds: ["anon", "bob"],
    });
    expect(done.ids).toStrictEqual(["anon", "bob"]);
  });

  it("leaves what changes nothing alone, and a mailbox with none names none", () => {
    expect(
      notices.rewrite({ notices: [{ actor: { id: "bob" } }], actorIds: ["bob"] }, MAP),
    ).toStrictEqual({
      set: {},
      ids: ["bob"],
    });
    expect(notices.rewrite({}, MAP)).toStrictEqual({ set: {}, ids: [] });
    expect(notices.rewrite({ notices: "x" }, MAP)).toStrictEqual({ set: {}, ids: [] });
  });
});

describe("a paused run and an answer record", () => {
  it("rewrite their JSON column and name its ids", () => {
    const run = { pending: [{ assignees: ["alice"], trail: [{ actor: { id: "alice" } }] }] };
    const answer = { actor: { id: "alice" }, assignees: ["bob"] };

    expect(runs.rewrite({ run: text(run) }, MAP)).toStrictEqual({
      set: {
        run: text({ pending: [{ assignees: ["anon"], trail: [{ actor: { id: "anon" } }] }] }),
        actorIds: ["anon"],
      },
      ids: ["anon"],
    });
    expect(answers.rewrite({ record: text(answer) }, MAP)).toStrictEqual({
      set: {
        record: text({ actor: { id: "anon" }, assignees: ["bob"] }),
        actorIds: ["anon", "bob"],
      },
      ids: ["anon", "bob"],
    });
  });

  it("name none when the column is empty or missing", () => {
    expect(runs.rewrite({}, MAP)).toStrictEqual({ set: {}, ids: [] });
    expect(answers.rewrite({ record: "" }, MAP)).toStrictEqual({ set: {}, ids: [] });
  });
});

describe("a thread status transition", () => {
  it("names the one actor it holds, replaced by the map", () => {
    expect(transitions.rewrite({ actor: "alice", actorIds: ["alice"] }, MAP)).toStrictEqual({
      set: { actor: "anon", actorIds: ["anon"] },
      ids: ["anon"],
    });
    expect(transitions.rewrite({ actor: "bob" }, MAP)).toStrictEqual({
      set: { actorIds: ["bob"] },
      ids: ["bob"],
    });
    expect(transitions.rewrite({ actor: "bob", actorIds: ["bob"] }, MAP)).toStrictEqual({
      set: {},
      ids: ["bob"],
    });
  });

  it("names none for a transition with no actor", () => {
    expect(transitions.rewrite({ actor: "" }, MAP)).toStrictEqual({ set: {}, ids: [] });
    expect(transitions.rewrite({}, MAP)).toStrictEqual({ set: {}, ids: [] });
  });
});

describe("an execution's history", () => {
  const record = {
    pauses: [{ actor: { id: "alice" } }],
    children: [{ pauses: [{ assignees: ["alice"] }] }],
  };

  it("rewrites its record and moves its revision up, so a compaction that read the older one cannot overwrite it", () => {
    const done = history.rewrite({ record: text(record), rev: 4, actorIds: ["alice"] }, MAP);

    expect(done.set).toStrictEqual({
      record: text({
        pauses: [{ actor: { id: "anon" } }],
        children: [{ pauses: [{ assignees: ["anon"] }] }],
      }),
      rev: 5,
      actorIds: ["anon"],
    });
    expect(done.ids).toStrictEqual(["anon"]);
  });

  it("counts a revision it has not from 0", () => {
    expect(history.rewrite({ record: text(record) }, MAP).set.rev).toBe(1);
    expect(history.rewrite({ record: text(record), rev: "x" }, MAP).set.rev).toBe(1);
  });

  it("rewrites its directives beside the record (#1529), with no revision: a compaction never writes them", () => {
    const steers = [{ steerId: "s-1", status: "pending", actor: { id: "alice", orgId: "o" } }];
    const done = history.rewrite({ record: text({}), steers, rev: 4, actorIds: ["alice"] }, MAP);

    expect(done.set).toStrictEqual({
      steers: [{ steerId: "s-1", status: "pending", actor: { id: "anon", orgId: "org-anon" } }],
      actorIds: ["anon"],
    });
    expect(done.ids).toStrictEqual(["anon"]);
  });

  it("leaves directives that name nobody it rewrites as they are, and a document with none", () => {
    const steers = [{ steerId: "s-1", status: "pending", actor: { id: "bob" } }];

    expect(history.rewrite({ record: text({}), steers, actorIds: ["bob"] }, MAP)).toStrictEqual({
      set: {},
      ids: ["bob"],
    });
    expect(history.rewrite({ record: text({}), actorIds: [] }, MAP)).toStrictEqual({
      set: {},
      ids: [],
    });
  });

  it("leaves the revision alone when the record did not change", () => {
    const done = history.rewrite({ record: text(record), rev: 4, actorIds: ["alice"] }, KEEP);

    expect(done.set).toStrictEqual({});
  });
});
