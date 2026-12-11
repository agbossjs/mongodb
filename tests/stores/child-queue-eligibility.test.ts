/**
 * agbossjs/agboss#1465: the claim filter a build's eligibility makes — pure, no server. A child with no
 * snapshot is claimed as before; one that names a snapshot only when its rank is at most the claimer's
 * and its (snapshot, entry) is among the claimer's; none of the claimer's entries: only unbuilt children.
 */
import { describe, expect, it } from "vitest";
import { eligibleFor } from "../../src/stores/child-queue/child-queue-documents.js";

describe("the child queue's eligibility filter", () => {
  it("no eligibility is no filter", () => {
    expect(eligibleFor(undefined)).toEqual({});
  });

  it("no entries claims only a child with no snapshot", () => {
    expect(eligibleFor({ buildSequence: 3, entries: [] })).toEqual({ snapshotHash: null });
  });

  it("entries claim a child with no snapshot, or one of its entries at a rank not above the claimer's", () => {
    expect(
      eligibleFor({
        buildSequence: 3,
        entries: [
          { snapshotHash: "h1", entryKey: "r:p:n" },
          { snapshotHash: "h2", entryKey: "r:p:m" },
        ],
      }),
    ).toEqual({
      $or: [
        { snapshotHash: null },
        {
          $and: [
            { buildSequence: { $lte: 3 } },
            {
              $or: [
                { snapshotHash: "h1", entryKey: "r:p:n" },
                { snapshotHash: "h2", entryKey: "r:p:m" },
              ],
            },
          ],
        },
      ],
    });
  });
});
