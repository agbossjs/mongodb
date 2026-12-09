/**
 * agbossjs/agboss#1472: the core hands a store the connection behind a guard proxy (the effect guard, #1459); the watch's
 * client is made from the settings the connection's constructor remembered, found under the proxy too.
 */
import { describe, expect, it } from "vitest";
import { MongoConnection } from "../../src/index.js";
import { watchClientOf } from "../../src/connection/watch-client.js";

describe("agbossjs/agboss#1472: the watch client of a connection behind a proxy", () => {
  it("is made from the connection's own settings, whether it is asked of the connection or of a proxy of it", async () => {
    const connection = new MongoConnection({ url: "mongodb://db:27017/app?replicaSet=rs0" });
    const behind = new Proxy(connection, {});

    const own = watchClientOf(connection);
    const proxied = watchClientOf(behind);

    expect(proxied.db.databaseName).toBe(own.db.databaseName);
    expect(proxied.livenessSeconds).toBe(own.livenessSeconds);
    await Promise.all([own.client.close(), proxied.client.close(), connection.onDestroy()]);
  });
});
