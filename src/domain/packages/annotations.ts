import type { Metadata } from "../../contracts.ts";

// A generated bundle writes a declaration's prose as the `description`
// annotation, and a descriptor carries prose as `about`. Every other annotation
// stays metadata, and an explicit `about` leaves them all in place.

const DESCRIPTION = "description";

export function describedBy(
  declaration: Readonly<{
    about?: string | undefined;
    $metadata?: Metadata | undefined;
  }>,
): Readonly<{ about?: string; metadata?: Metadata }> {
  const { about, $metadata } = declaration;
  if (about !== undefined)
    return {
      about,
      ...($metadata === undefined ? {} : { metadata: $metadata }),
    };
  if ($metadata === undefined) return {};
  const { [DESCRIPTION]: description, ...rest } = $metadata;
  if (typeof description !== "string") return { metadata: $metadata };
  return {
    about: description,
    ...(Object.keys(rest).length === 0 ? {} : { metadata: rest }),
  };
}
