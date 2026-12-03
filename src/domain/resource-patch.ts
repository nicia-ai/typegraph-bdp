import {
  type Fault,
  type JsonPatch,
  type JsonValue,
  type Resource,
  type WritableResource,
  writableResourceSchema,
} from "../contracts.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import {
  arrayIndex,
  canonicalJson,
  decodePointer,
  isJsonArray,
  isJsonObject,
  writableDocument,
} from "./resource-value.ts";

const writableRoots: ReadonlySet<string> = new Set([
  "type",
  "authority",
  "body",
  "metadata",
]);

const patchFault = (detail: string): Result<never, Fault> =>
  err({ code: "invalid-parameter", detail });

function writablePointer(
  pointer: string,
): Result<ReadonlyArray<string>, Fault> {
  const parts = decodePointer(pointer);
  const first = parts[0];
  if (first === undefined || !writableRoots.has(first))
    return patchFault(`Read-only or invalid patch path: ${pointer}`);
  return ok(parts);
}

function child(value: JsonValue, key: string): JsonValue | undefined {
  if (isJsonArray(value)) {
    const index = arrayIndex(key);
    return index === undefined ? undefined : value[index];
  }
  return isJsonObject(value) && Object.hasOwn(value, key) ?
      value[key]
    : undefined;
}

function lookup(
  value: JsonValue,
  path: ReadonlyArray<string>,
): JsonValue | undefined {
  return path.reduce<JsonValue | undefined>(
    (parent, key) => (parent === undefined ? undefined : child(parent, key)),
    value,
  );
}

type Edit =
  | Readonly<{ kind: "add" | "replace"; value: JsonValue }>
  | Readonly<{ kind: "remove" }>;

function editChild(
  input: Readonly<{ target: JsonValue; key: string; edit: Edit }>,
): Result<JsonValue, Fault> {
  const { target, key, edit } = input;
  if (isJsonArray(target)) {
    const index =
      key === "-" && edit.kind === "add" ? target.length : arrayIndex(key);
    const end = edit.kind === "add" ? target.length : target.length - 1;
    if (index === undefined || index > end)
      return patchFault("Array index is out of bounds");
    const copy = [...target];
    if (edit.kind === "remove") copy.splice(index, 1);
    else copy.splice(index, edit.kind === "add" ? 0 : 1, edit.value);
    return ok(copy);
  }
  if (!isJsonObject(target))
    return patchFault("Patch parent must be an object or array");
  if (edit.kind !== "add" && !Object.hasOwn(target, key))
    return patchFault("Patch target does not exist");
  if (edit.kind === "remove")
    return ok(
      Object.fromEntries(
        Object.entries(target).filter(([member]) => member !== key),
      ),
    );
  return ok({ ...target, [key]: edit.value });
}

function editAt(
  input: Readonly<{
    target: JsonValue;
    path: ReadonlyArray<string>;
    edit: Edit;
  }>,
): Result<JsonValue, Fault> {
  const { target, path, edit } = input;
  const [key, ...rest] = path;
  if (key === undefined) return patchFault("Patch path is empty");
  if (rest.length === 0) return editChild({ target, key, edit });
  const nested = child(target, key);
  if (nested === undefined) return patchFault("Patch parent does not exist");
  const result = editAt({ target: nested, path: rest, edit });
  return result.ok ?
      editChild({ target, key, edit: { kind: "replace", value: result.value } })
    : result;
}

function applyOperation(
  target: JsonValue,
  operation: JsonPatch[number],
): Result<JsonValue, Fault> {
  const path = writablePointer(operation.path);
  if (!path.ok) return path;
  switch (operation.op) {
    case "add":
    case "replace":
      return editAt({
        target,
        path: path.value,
        edit: { kind: operation.op, value: operation.value },
      });
    case "remove":
      return editAt({ target, path: path.value, edit: { kind: "remove" } });
    case "test": {
      const actual = lookup(target, path.value);
      return (
          actual !== undefined &&
            canonicalJson(actual) === canonicalJson(operation.value)
        ) ?
          ok(target)
        : patchFault("JSON Patch test did not match");
    }
    case "copy":
    case "move": {
      const from = writablePointer(operation.from);
      if (!from.ok) return from;
      const original = lookup(target, from.value);
      if (original === undefined)
        return patchFault("Patch source does not exist");
      if (operation.op === "copy")
        return editAt({
          target,
          path: path.value,
          edit: { kind: "add", value: original },
        });
      const isPrefix = from.value.every(
        (segment, index) => segment === path.value[index],
      );
      if (isPrefix && from.value.length === path.value.length)
        return ok(target);
      if (isPrefix)
        return patchFault("Cannot move a value into its descendant");
      const removed = editAt({
        target,
        path: from.value,
        edit: { kind: "remove" },
      });
      return removed.ok ?
          editAt({
            target: removed.value,
            path: path.value,
            edit: { kind: "add", value: original },
          })
        : removed;
    }
    default:
      return assertNever(operation);
  }
}

export function patchResource(
  input: Readonly<{ resource: WritableResource | Resource; patch: JsonPatch }>,
): Result<WritableResource, Fault> {
  let target: JsonValue = writableDocument(input.resource);
  for (const operation of input.patch) {
    const result = applyOperation(target, operation);
    if (!result.ok) return result;
    target = result.value;
  }
  const parsed = writableResourceSchema.safeParse(target);
  return parsed.success ?
      ok(parsed.data)
    : err({
        code: "validation-failed",
        detail: "Patch produces an invalid resource",
      });
}
