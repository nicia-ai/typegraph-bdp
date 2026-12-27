import type { Fault, JsonPatch, JsonValue } from "../contracts.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import { refuse } from "./fault.ts";
import {
  arrayIndex,
  childOf,
  decodePointer,
  isJsonArray,
  isJsonObject,
  sameJson,
  valueAt,
  withMember,
} from "./json.ts";

// RFC 6902 over one value, all operations or none.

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
      return refuse("validation-failed", "Array index is out of bounds");
    const copy = [...target];
    if (edit.kind === "remove") copy.splice(index, 1);
    else copy.splice(index, edit.kind === "add" ? 0 : 1, edit.value);
    return ok(copy);
  }
  if (!isJsonObject(target))
    return refuse(
      "validation-failed",
      "Patch parent must be an object or array",
    );
  if (edit.kind !== "add" && !Object.hasOwn(target, key))
    return refuse("validation-failed", "Patch target does not exist");
  if (edit.kind === "remove")
    return ok(
      Object.fromEntries(
        Object.entries(target).filter(([member]) => member !== key),
      ),
    );
  return ok(withMember(target, key, edit.value));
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
  if (key === undefined)
    return edit.kind === "remove" ?
        refuse("validation-failed", "A patch cannot remove the whole value")
      : ok(edit.value);
  if (rest.length === 0) return editChild({ target, key, edit });
  const nested = childOf(target, key);
  if (nested === undefined)
    return refuse("validation-failed", "Patch parent does not exist");
  const result = editAt({ target: nested, path: rest, edit });
  return result.ok ?
      editChild({ target, key, edit: { kind: "replace", value: result.value } })
    : result;
}

function applyOperation(
  target: JsonValue,
  operation: JsonPatch[number],
): Result<JsonValue, Fault> {
  const path = decodePointer(operation.path);
  switch (operation.op) {
    case "add":
    case "replace":
      return editAt({
        target,
        path,
        edit: { kind: operation.op, value: operation.value },
      });
    case "remove":
      return editAt({ target, path, edit: { kind: "remove" } });
    case "test": {
      const actual = valueAt(target, path);
      return actual !== undefined && sameJson(actual, operation.value) ?
          ok(target)
        : err({
            code: "precondition-failed",
            detail: "JSON Patch test did not match",
          });
    }
    case "copy":
    case "move": {
      const from = decodePointer(operation.from);
      const original = valueAt(target, from);
      if (original === undefined)
        return refuse("validation-failed", "Patch source does not exist");
      const add: Edit = { kind: "add", value: original };
      if (operation.op === "copy") return editAt({ target, path, edit: add });
      const isPrefix = from.every((segment, index) => segment === path[index]);
      if (isPrefix && from.length === path.length) return ok(target);
      if (isPrefix)
        return refuse(
          "validation-failed",
          "Cannot move a value into its descendant",
        );
      const removed = editAt({ target, path: from, edit: { kind: "remove" } });
      return removed.ok ?
          editAt({ target: removed.value, path, edit: add })
        : removed;
    }
    default:
      return assertNever(operation);
  }
}

export function applyPatch(
  value: JsonValue,
  patch: JsonPatch,
): Result<JsonValue, Fault> {
  let target = value;
  for (const operation of patch) {
    const result = applyOperation(target, operation);
    if (!result.ok) return result;
    target = result.value;
  }
  return ok(target);
}
