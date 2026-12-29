import type { Fault, JsonValue, Metadata } from "../contracts.ts";
import type { Edit } from "../contracts/calls.ts";
import type { BeadSchema } from "../contracts/model.ts";
import { assertNever, ok, type Result } from "../result.ts";
import { refuse } from "./fault.ts";
import { isJsonObject } from "./json.ts";
import { applyPatch } from "./json-patch.ts";
import type { Schemas } from "./packages/schemas.ts";
import {
  assignedMember,
  checkPatch,
  forgedMember,
  restoreMembers,
} from "./protected-members.ts";

// One transformation of a body or of metadata, against the value it edits. A
// target with no live state has no value, so only a fresh one can be supplied.

// Whose edit it is. A caller can neither set nor drop what only the service
// writes. An implementation may set it on a caller's behalf, and the package
// that owns the type says the whole of what it leaves.
export type Author = "caller" | "implementation" | "owner";

export function applyEdit(
  input: Readonly<{
    edit: Edit;
    current: JsonValue | undefined;
    // An open record a merge starts from when the value is absent.
    absentMerges: boolean;
    schema: BeadSchema;
    schemas: Schemas;
    author: Author;
  }>,
): Result<JsonValue, Fault> {
  const { edit, current, absentMerges, schema, schemas, author } = input;
  const settled = (candidate: JsonValue): Result<JsonValue, Fault> => {
    if (author === "owner" || current === undefined) return ok(candidate);
    const restored = restoreMembers({
      schema,
      schemas,
      stored: current,
      candidate,
    });
    if (!restored.ok || author !== "caller") return restored;
    const forged = forgedMember({
      schema,
      schemas,
      value: restored.value,
      stored: current,
    });
    return forged === undefined ? restored : (
        refuse("validation-failed", `${forged} is written only by the service`)
      );
  };
  if (edit.kind === "jsonpatch") {
    if (current === undefined)
      return refuse(
        "validation-failed",
        "A JSON Patch needs an existing value",
      );
    const checked =
      author === "caller" ?
        checkPatch({ schema, schemas, stored: current, patch: edit.operations })
      : ok(edit.operations);
    if (!checked.ok) return checked;
    const patched = applyPatch(current, checked.value);
    return patched.ok ? settled(patched.value) : patched;
  }
  const assigned =
    author === "caller" ?
      assignedMember({ schema, schemas, value: edit.value, stored: current })
    : undefined;
  if (assigned !== undefined)
    return refuse(
      "validation-failed",
      `${assigned} is written only by the service`,
    );
  const candidate = merged({ edit, current, absentMerges });
  return candidate.ok ? settled(candidate.value) : candidate;
}

function merged(
  input: Readonly<{
    edit: Extract<Edit, { kind: "replace" | "merge" }>;
    current: JsonValue | undefined;
    absentMerges: boolean;
  }>,
): Result<JsonValue, Fault> {
  const { edit, current, absentMerges } = input;
  switch (edit.kind) {
    case "replace":
      return ok(edit.value);
    case "merge": {
      const base: JsonValue | undefined =
        current === undefined && absentMerges ? {} : current;
      return isJsonObject(base) ?
          ok(mergeMembers(base, edit.value))
        : refuse("validation-failed", "A merge needs a record");
    }
    default:
      return assertNever(edit);
  }
}

// Each supplied property replaces the whole of its own, and null is a value.
const mergeMembers = (base: Metadata, supplied: Metadata): Metadata =>
  Object.fromEntries([...Object.entries(base), ...Object.entries(supplied)]);
