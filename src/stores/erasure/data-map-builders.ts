import { DataKey, DataKind, ErasureAction, type DataMapCollection } from "@agboss/core";

/**
 * Shorthand for writing the data maps of the MongoDB stores (agbossjs/agboss#1470, ADR-0037): the kinds, actions and
 * keys, and one collection read from its fields by kind.
 */

export const { Payload, Identity, Amount, None } = DataKind;
export const { Delete, PayloadTombstone, ClearField, Keep } = ErasureAction;
export const { Tenant, Owner, Thread, Root, Execution } = DataKey;

/** The fields of a collection by kind: `{ [DataKind.Payload]: "a, b" }`. */
type ByKind = Readonly<Partial<Record<DataKind, string>>>;

function fieldsOf(byKind: ByKind): Readonly<Record<string, DataKind>> {
  const columns: Record<string, DataKind> = {};
  for (const kind of Object.values(DataKind))
    for (const name of (byKind[kind] ?? "").split(",").map((text) => text.trim()))
      if (name !== "") columns[name] = kind;
  return columns;
}

/** One collection, its fields read from `byKind`. */
export const collection = (
  erasure: ErasureAction,
  keys: DataMapCollection["keys"],
  byKind: ByKind,
  actorColumns?: readonly string[],
): DataMapCollection => ({
  erasure,
  keys,
  columns: fieldsOf(byKind),
  ...(actorColumns === undefined ? {} : { actorColumns }),
});
