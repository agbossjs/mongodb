/**
 * A recording fake of a database (no server): every collection command is logged with its collection, its method and its
 * arguments, and answered from a script (by `collection.method`, in order) or by the default of the method. A cursor
 * (`find`, `aggregate`) logs `sort` and `limit` too and answers its script on `toArray`.
 */
export interface Call {
  readonly collection: string;
  readonly method: string;
  readonly args: readonly unknown[];
}

export const SESSION = { id: "session" };

const DEFAULTS: Record<string, unknown> = {
  findOne: null,
  findOneAndUpdate: null,
  updateOne: { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 },
  updateMany: { matchedCount: 1, modifiedCount: 1 },
  insertOne: { acknowledged: true },
  deleteOne: { deletedCount: 1 },
  deleteMany: { deletedCount: 0 },
  distinct: [],
  countDocuments: 0,
};

export interface RecordingDb {
  readonly calls: Call[];
  readonly db: { readonly collection: (name: string) => object };
  readonly connection: {
    readonly db: RecordingDb["db"];
    readonly inTransaction: (work: (transaction: unknown) => Promise<unknown>) => Promise<unknown>;
  };
  readonly of: (collectionName: string, method?: string) => Call[];
}

export function recordingDb(script: Record<string, unknown[]> = {}): RecordingDb {
  const calls: Call[] = [];
  const queued = new Map(Object.entries(script).map(([key, answers]) => [key, [...answers]]));
  const collection = (name: string) =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (...args: unknown[]) => {
            calls.push({ collection: name, method, args });
            const key = `${name}.${method}`;
            if (method !== "find" && method !== "aggregate") {
              const list = queued.get(key);
              const answer =
                list !== undefined && list.length > 0 ? list.shift() : DEFAULTS[method];
              return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
            }
            const cursor = {
              sort: (...sortArgs: unknown[]) => {
                calls.push({ collection: name, method: "sort", args: sortArgs });
                return cursor;
              },
              limit: (...limitArgs: unknown[]) => {
                calls.push({ collection: name, method: "limit", args: limitArgs });
                return cursor;
              },
              toArray: () => Promise.resolve(queued.get(key)?.shift() ?? []),
            };
            return cursor;
          },
      },
    );
  const db = { collection };
  const connection = {
    db,
    inTransaction: (work: (transaction: unknown) => Promise<unknown>) =>
      work({ db, session: SESSION }),
  };
  const of = (collectionName: string, method?: string): Call[] =>
    calls.filter(
      (call) =>
        call.collection === collectionName && (method === undefined || call.method === method),
    );
  return { calls, db, connection, of };
}
