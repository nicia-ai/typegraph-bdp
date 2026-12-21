import type { Distribution } from "../domain/packages/distribution.ts";
import type { Implementation } from "../engine/implementation.ts";
import { err } from "../result.ts";

// Pairs every operation a distribution declares with its implementation. One
// that has none yet is installed with its whole signature and refuses each
// Call, so it never answers with a result it did not work out.
export function operationsOf(
  { operations = {} }: Distribution,
  implemented: Readonly<Record<string, Implementation>>,
): Readonly<Record<string, Implementation>> {
  const pending = Object.keys(operations).map(
    (member): [string, Implementation] => [
      member,
      {
        prepare: () =>
          err({
            code: "capability-not-supported",
            detail: `${member} is not implemented by this service`,
          }),
      },
    ],
  );
  return { ...Object.fromEntries(pending), ...implemented };
}
