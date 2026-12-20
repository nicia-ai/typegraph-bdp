import type { Fault, JsonValue, Metadata } from "../contracts.ts";
import type { Edit } from "../contracts/calls.ts";
import type { BeadSchema } from "../contracts/model.ts";
import { assertNever, err, ok, type Result } from "../result.ts";
import { isJsonObject } from "./json.ts";
import { applyPatch } from "./json-patch.ts";
import {
  assignedMember,
  checkPatch,
  type LinkSchemas,
  restoreMembers,
} from "./protected-members.ts";

// One transformation of a body or of metadata, against the value it edits. A
// target with no live state has no value, so only a fresh one can be supplied.

const refuse = (detail: string): Result<never, Fault> =>
  err({ code: "validation-failed", detail });

export function applyEdit(
  input: Readonly<{
    edit: Edit;
    current: JsonValue | undefined;
    // An open record a merge starts from when the value is absent.
    absentMerges: boolean;
    schema: BeadSchema;
    links: LinkSchemas;
    // Only the service may assign members the schema keeps from callers.
    origin: "caller" | "service";
  }>,
): Result<JsonValue, Fault> {
  const { edit, current, absentMerges, schema, links, origin } = input;
  if (edit.kind === "jsonpatch") {
    if (current === undefined)
      return refuse("A JSON Patch needs an existing value");
    const checked =
      origin === "service" ?
        ok(edit.operations)
      : checkPatch({ schema, links, stored: current, patch: edit.operations });
    if (!checked.ok) return checked;
    const patched = applyPatch(current, checked.value);
    return patched.ok ?
        restoreMembers({
          schema,
          links,
          stored: current,
          candidate: patched.value,
        })
      : patched;
  }
  const assigned =
    origin === "service" ? undefined : (
      assignedMember({ schema, links, value: edit.value, stored: current })
    );
  if (assigned !== undefined)
    return refuse(`${assigned} is written only by the service`);
  const candidate = merged({ edit, current, absentMerges });
  if (!candidate.ok || current === undefined) return candidate;
  return restoreMembers({
    schema,
    links,
    stored: current,
    candidate: candidate.value,
  });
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
        : refuse("A merge needs a record");
    }
    default:
      return assertNever(edit);
  }
}

// Each supplied property replaces the whole of its own, and null is a value.
const mergeMembers = (base: Metadata, supplied: Metadata): Metadata =>
  Object.fromEntries([...Object.entries(base), ...Object.entries(supplied)]);
