import { parsedStoredJson, readStoredValue } from "@agboss/core/stores";
import type { z } from "zod";

/**
 * The text as JSON (#906 D4, #1121, #1166): a text that is not JSON is refused as a record that fails
 * its schema is, with `StoreError.UnreadableRecord` naming `what` and the store's own keys of the row,
 * never the text — the core's `parsedStoredJson`.
 */
export function parsedOrUnreadable(
  what: string,
  text: string,
  ids: Readonly<Record<string, string | undefined>>,
  reviver?: (key: string, value: unknown) => unknown,
): unknown {
  return parsedStoredJson({
    what,
    text,
    ids,
    ...(reviver === undefined ? {} : { reviver }),
  });
}

/**
 * A stored document read with its schema (#1230): a document of the wrong shape, or a field of the wrong type (a BSON
 * Binary, an object or a number where a text belongs), is `StoreError.UnreadableRecord` naming `what`, the ids the
 * document's own columns give (`idColumns`: label → field) and the failing paths — never a raw `ZodError`, never a value.
 */
export function readDocument<TSchema extends z.ZodType>(
  what: string,
  found: unknown,
  schema: TSchema,
  idColumns: Readonly<Record<string, string>> = {},
): z.output<TSchema> {
  const columns =
    typeof found === "object" && found !== null ? (found as Record<string, unknown>) : {};
  // a field that is no text names no id
  const ids = Object.fromEntries(
    Object.entries(idColumns).map(([label, field]) => {
      const id = columns[field];
      return [label, typeof id === "string" ? id : undefined];
    }),
  );
  return readStoredValue({ what, value: found, schema, ids });
}

/** The text as JSON of a shape (#1230): not JSON, nested too deep or of the wrong shape is unreadable, as the document's own schema failing is. */
export function parsedAs<TSchema extends z.ZodType>(
  what: string,
  text: string,
  ids: Readonly<Record<string, string | undefined>>,
  schema: TSchema,
): z.output<TSchema> {
  return parsedStoredJson({ what, text, ids, schema });
}
