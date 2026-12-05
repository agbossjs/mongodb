import type { Document } from "mongodb";

/**
 * Two mailboxes of one pause become one (agbossjs/agboss#1471): an actor's anonymisation moves the mailbox of the raw id to
 * its pseudonym's key, and a write that came after the rewrite was recorded has made a mailbox there already. The notices are
 * united, never dropped and never delivered twice: those already delivered of either (a leading run, `delivered`) stay
 * delivered and go first, the undelivered ones follow, each group in the order written (`writtenAt`, then `seq`), the places
 * (`seq`) numbered again. The head of the delivery is the earliest undelivered one; the retry state is the more urgent of
 * the two (the fewer attempts' due time, the larger attempt count); a dead mailbox stays dead.
 */

interface Notice {
  readonly seq?: number;
  readonly writtenAt?: Date;
}

const noticesOf = (box: Document): Notice[] =>
  Array.isArray(box.notices) ? (box.notices as Notice[]) : [];

const deliveredOf = (box: Document): number =>
  Math.min(typeof box.delivered === "number" ? box.delivered : 0, noticesOf(box).length);

const timeOf = (notice: Notice): number => notice.writtenAt?.getTime() ?? 0;

const inOrder = (notices: readonly Notice[]): Notice[] =>
  [...notices].sort((a, b) => timeOf(a) - timeOf(b) || (a.seq ?? 0) - (b.seq ?? 0));

/** The earlier of two optional dates (a missing one never wins). */
const earlier = (a: unknown, b: unknown): Date | null => {
  const dates = [a, b].filter((one): one is Date => one instanceof Date);
  return dates.length === 0 ? null : dates.reduce((x, y) => (x.getTime() <= y.getTime() ? x : y));
};

/** `target` (the pseudonym's mailbox) with `source` (the raw one, already rewritten) merged into it. */
export function mergedMailbox(target: Document, source: Document): Document {
  const t = noticesOf(target);
  const s = noticesOf(source);
  const delivered = [...t.slice(0, deliveredOf(target)), ...s.slice(0, deliveredOf(source))];
  const waiting = [...t.slice(deliveredOf(target)), ...s.slice(deliveredOf(source))];
  const notices = [...inOrder(delivered), ...inOrder(waiting)].map((notice, index) => ({
    ...notice,
    seq: index + 1,
  }));
  const hasWaiting = waiting.length > 0;
  const heads = [target, source].filter((box) => noticesOf(box).length > deliveredOf(box));
  const attempts = (box: Document): number => (typeof box.attempts === "number" ? box.attempts : 0);
  return {
    ...target,
    notices,
    delivered: delivered.length,
    actorIds: [
      ...new Set([
        ...((target.actorIds as string[] | undefined) ?? []),
        ...((source.actorIds as string[] | undefined) ?? []),
      ]),
    ],
    isDead: target.isDead === true || source.isDead === true,
    attempts: Math.max(attempts(target), attempts(source)),
    headWrittenAt: hasWaiting
      ? heads
          .map((box): unknown => box.headWrittenAt)
          .reduce<Date | null>((x, y) => earlier(x, y), null)
      : null,
    nextAttemptAt: hasWaiting
      ? heads
          .map((box): unknown => box.nextAttemptAt)
          .reduce<Date | null>((x, y) => earlier(x, y), null)
      : null,
    problem:
      (target.problem as string | null | undefined) ??
      (source.problem as string | null | undefined) ??
      null,
    // a claim on either is the other's no more: the mailbox is claimed again by the next delivery
    claimToken: null,
    claimedUntil: null,
  };
}
