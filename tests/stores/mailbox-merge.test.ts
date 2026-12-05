import { describe, expect, it } from "vitest";
import { mergedMailbox } from "../../src/stores/actors/mailbox-merge.js";

/**
 * agbossjs/agboss#1471: the mailbox of an anonymised actor's raw id and the one of its pseudonym become one — no notice lost
 * and none delivered twice (values by hand, no server).
 */
const at = (minute: number): Date => new Date(Date.UTC(2026, 0, 5, 9, minute));
const notice = (kind: string, minute: number, seq: number) => ({
  kind,
  writtenAt: at(minute),
  seq,
});

describe("two mailboxes of one pause merged", () => {
  const target = {
    _id: "t/p/anon:1",
    recipient: "anon:1",
    notices: [notice("opened", 1, 1), notice("changed", 5, 2)],
    delivered: 1,
    attempts: 2,
    nextAttemptAt: at(30),
    headWrittenAt: at(5),
    isDead: false,
    actorIds: ["anon:1"],
    claimToken: "x",
    claimedUntil: at(40),
  };
  const source = {
    _id: "t/p/anon:1",
    recipient: "anon:1",
    notices: [notice("asked", 0, 1), notice("closed", 9, 2)],
    delivered: 1,
    attempts: 0,
    nextAttemptAt: at(20),
    headWrittenAt: at(9),
    isDead: false,
    actorIds: ["anon:1", "bob"],
    claimToken: null,
    claimedUntil: null,
  };

  it("keeps every notice, the delivered ones first and still delivered, numbered again", () => {
    const merged = mergedMailbox(target, source);

    expect((merged.notices as { kind: string; seq: number }[]).map((n) => [n.kind, n.seq])).toEqual(
      [
        ["asked", 1],
        ["opened", 2],
        ["changed", 3],
        ["closed", 4],
      ],
    );
    expect(merged.delivered).toBe(2);
  });

  it("takes the earliest head and due time of what is undelivered, the most attempts, the union of actors, no claim", () => {
    const merged = mergedMailbox(target, source);

    expect(merged).toMatchObject({
      headWrittenAt: at(5),
      nextAttemptAt: at(20),
      attempts: 2,
      isDead: false,
      claimToken: null,
      claimedUntil: null,
    });
    expect([...(merged.actorIds as string[])].sort()).toEqual(["anon:1", "bob"]);
  });

  it("a merge with everything delivered is idle: no head, no due time; a dead mailbox stays dead", () => {
    const done = { ...target, delivered: 2 };
    const finished = { ...source, delivered: 2, isDead: true };

    expect(mergedMailbox(done, finished)).toMatchObject({
      delivered: 4,
      headWrittenAt: null,
      nextAttemptAt: null,
      isDead: true,
    });
  });
});
