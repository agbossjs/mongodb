/**
 * The instance's shared change stream of the execution streams: one stream however many readers, opened with the first and
 * closed with the last; a change of a tree's head wakes that tree's readers only, a stream opened again wakes every one.
 */
import { describe, expect, it, vi } from "vitest";
import { MongoStreamWatches } from "../../src/stores/execution-stream/stream-watch.js";
import { MongoQueueWatch } from "../../src/stores/queue-watch.js";

vi.mock("../../src/stores/queue-watch.js", () => ({ MongoQueueWatch: { open: vi.fn() } }));

/** A watch whose stream is a function the test calls with the change it wants heard. */
function opening() {
  const state: { hear: (change?: object) => void; closed: number; opened: number } = {
    hear: () => undefined,
    closed: 0,
    opened: 0,
  };
  const open = vi.spyOn(MongoQueueWatch, "open");
  open.mockImplementation((_connection, _clock, _warn, onQueued) => {
    state.opened += 1;
    state.hear = onQueued;
    return Promise.resolve({
      close: () => {
        state.closed += 1;
        return Promise.resolve();
      },
    } as never);
  });
  return state;
}

const watches = () =>
  new MongoStreamWatches({} as never, { now: () => new Date(0) } as never, { write: vi.fn() });

describe("MongoStreamWatches", () => {
  it("one stream for the readers of any tree; a change of one tree wakes its readers only", async () => {
    const stream = opening();
    const shared = watches();
    const a = vi.fn();
    const b = vi.fn();
    const other = vi.fn();
    await shared.watch("tree-a", a);
    await shared.watch("tree-a", b);
    await shared.watch("tree-b", other);

    stream.hear({ documentKey: { _id: "tree-a" } });

    expect(stream.opened).toBe(1);
    expect([a, b, other].map((wake) => wake.mock.calls.length)).toEqual([1, 1, 0]);
  });

  it("a stream opened again after a loss (no change named) wakes every reader once", async () => {
    const stream = opening();
    const shared = watches();
    const a = vi.fn();
    const b = vi.fn();
    await shared.watch("tree-a", a);
    await shared.watch("tree-b", b);

    stream.hear(undefined);

    expect([a, b].map((wake) => wake.mock.calls.length)).toEqual([1, 1]);
  });

  it("the stream is closed with the last reader, and not before; a closed reader is not woken", async () => {
    const stream = opening();
    const shared = watches();
    const a = vi.fn();
    const first = await shared.watch("tree-a", a);
    const second = await shared.watch("tree-a", vi.fn());

    await first.close();
    expect(stream.closed).toBe(0);
    stream.hear({ documentKey: { _id: "tree-a" } });
    expect(a).not.toHaveBeenCalled();
    await second.close();

    expect(stream.closed).toBe(1);
  });
});
