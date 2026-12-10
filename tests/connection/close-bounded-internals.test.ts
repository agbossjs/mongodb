/**
 * agbossjs/agboss#1349: the internals of the driver the bounded stop reaches are read by name, and a getter that throws is
 * the internal missing — never the driver's own error escaping as an untyped one.
 */
import type { MongoClient } from "mongodb";
import { describe, expect, it } from "vitest";
import { missingDriverInternal } from "../../src/connection/close-bounded.js";

const clientOf = (topology: unknown): MongoClient => ({ topology }) as never;
const server = (checkedOut: unknown) => ({ pool: { checkedOut } });
const topologyWith = (servers: unknown) => ({ close: () => undefined, s: { servers } });

describe("the driver internals the bounded stop reaches", () => {
  it("are all there when the topology closes, holds its servers in a Map and each pool its checked-out set", () => {
    const servers = new Map([["a", server(new Set())]]);

    expect(missingDriverInternal(clientOf(topologyWith(servers)))).toBeUndefined();
  });

  it("name the first one missing", () => {
    expect(missingDriverInternal(clientOf(undefined))).toBe("client.topology (an object)");
    expect(missingDriverInternal(clientOf(null))).toBe("client.topology (an object)");
    expect(missingDriverInternal(clientOf({ s: { servers: new Map() } }))).toBe(
      "client.topology.close (a function)",
    );
    expect(missingDriverInternal(clientOf(topologyWith([])))).toBe(
      "client.topology.s.servers (a Map)",
    );
    expect(missingDriverInternal(clientOf(topologyWith(new Map([["a", server([])]]))))).toBe(
      "client.topology.s.servers[].pool.checkedOut (a Set)",
    );
  });

  it("take a getter that throws for the internal missing, not for the driver's error", () => {
    const client = {
      get topology(): never {
        throw new Error("the driver reshaped it");
      },
    } as never;
    const inner = clientOf({
      close: () => undefined,
      get s(): never {
        throw new Error("the driver reshaped it");
      },
    });

    expect(missingDriverInternal(client)).toBe("client.topology (an object)");
    expect(missingDriverInternal(inner)).toBe("client.topology.s.servers (a Map)");
  });

  it("name the internal whose getter throws, whichever of them it is", () => {
    const throws = (): never => {
      throw new Error("the driver reshaped it");
    };
    const servers = (pool: unknown) => new Map([["a", { pool }]]);

    expect(
      missingDriverInternal(
        clientOf({
          get close(): never {
            return throws();
          },
          s: { servers: new Map() },
        }),
      ),
    ).toBe("client.topology.close (a function)");
    expect(
      missingDriverInternal(
        clientOf({
          close: () => undefined,
          s: {
            get servers(): never {
              return throws();
            },
          },
        }),
      ),
    ).toBe("client.topology.s.servers (a Map)");
    expect(
      missingDriverInternal(
        clientOf(
          topologyWith(
            servers({
              get checkedOut(): never {
                return throws();
              },
            }),
          ),
        ),
      ),
    ).toBe("client.topology.s.servers[].pool.checkedOut (a Set)");
    expect(
      missingDriverInternal(
        clientOf(
          topologyWith(
            new Map([
              [
                "a",
                {
                  get pool(): never {
                    return throws();
                  },
                },
              ],
            ]),
          ),
        ),
      ),
    ).toBe("client.topology.s.servers[].pool.checkedOut (a Set)");
  });
});
