import { CORE } from "./authorities.ts";
import {
  type InstalledType,
  operationId,
  registrationKey,
  WRITE_ACTIONS,
  type WriteAction,
} from "./descriptors.ts";
import { invalidPackage, type Member, resolveName } from "./namespace.ts";
import { type InstalledOperation, matchesSignature } from "./operations.ts";
import type { Schemas } from "./schemas.ts";
import { typeKey } from "./schemas.ts";

// Which operation carries out each generic write of a type. A registration names
// it as any other name in the defining package is resolved.

export function registerWrites(
  input: Readonly<{
    schemas: Schemas;
    members: ReadonlyArray<Member>;
    types: ReadonlyMap<string, InstalledType>;
    operations: ReadonlyMap<string, InstalledOperation>;
  }>,
): ReadonlyMap<string, InstalledType> {
  const { schemas, members, types, operations } = input;
  const own = new Map<string, InstalledType["writes"]>();
  for (const member of members) {
    if (member.kind !== "type") continue;
    const { space, path, declaration } = member;
    const writes: Partial<Record<WriteAction, string>> = {};
    for (const action of WRITE_ACTIONS) {
      const name = declaration.$metadata?.[registrationKey(action)];
      if (name === undefined) continue;
      const found =
        typeof name === "string" ? resolveName(member, name) : undefined;
      const operation =
        found === undefined ? undefined : (
          operations.get(operationId(found.space.name, found.path))
        );
      const core = [...operations.values()].find(
        (candidate) =>
          candidate.authority === CORE && candidate.member === action,
      );
      if (
        operation === undefined ||
        core === undefined ||
        !matchesSignature(schemas, operation, core)
      )
        throw invalidPackage(
          space.name,
          `${path} registers no operation with Core's ${action} signature`,
        );
      writes[action] = operation.id;
    }
    own.set(typeKey({ authority: space.authority, type: path }), writes);
  }
  return new Map(
    [...types].map(([key, type]) => [
      key,
      {
        ...type,
        // The nearest registration wins, so ancestors are spread first.
        writes: [type.type, ...type.supertypes]
          .toReversed()
          .reduce<InstalledType["writes"]>(
            (effective, item) => ({ ...effective, ...own.get(typeKey(item)) }),
            {},
          ),
      },
    ]),
  );
}
