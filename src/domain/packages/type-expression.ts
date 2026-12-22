import { err, ok, type Result } from "../../result.ts";

// A type written as an application, `set<ref<Memory>>`, is the same
// declaration as its expanded form: the head names the type and each argument
// becomes one positional entry of `arguments`. Bundles generated from Lumen
// carry this spelling beside the expanded one.

export type TypeApplication = Readonly<{
  type: string;
  arguments?: ReadonlyArray<TypeApplication>;
}>;

const OPEN = "<";
const CLOSE = ">";
const SEPARATOR = ",";

export function isTypeApplication(type: string): boolean {
  return type.includes(OPEN) || type.includes(CLOSE);
}

export function parseTypeApplication(
  text: string,
): Result<TypeApplication, string> {
  let position = 0;
  const skipSpace = (): void => {
    while (text[position] === " ") position += 1;
  };
  const refuse = (detail: string): Result<never, string> =>
    err(`The type ${text} ${detail}`);
  const parse = (): Result<TypeApplication, string> => {
    skipSpace();
    const start = position;
    while (
      position < text.length &&
      ![OPEN, CLOSE, SEPARATOR, " "].includes(text.charAt(position))
    )
      position += 1;
    const head = text.slice(start, position);
    if (head === "") return refuse(`names no type at offset ${start}`);
    skipSpace();
    if (text[position] !== OPEN) return ok({ type: head });
    position += 1;
    const supplied: TypeApplication[] = [];
    for (;;) {
      const argument = parse();
      if (!argument.ok) return argument;
      supplied.push(argument.value);
      skipSpace();
      const next = text[position];
      position += 1;
      if (next === CLOSE) return ok({ type: head, arguments: supplied });
      if (next !== SEPARATOR)
        return refuse(`has an unclosed argument list after ${head}`);
    }
  };
  const parsed = parse();
  if (!parsed.ok) return parsed;
  skipSpace();
  return position === text.length ?
      parsed
    : refuse(`has unexpected text at offset ${position}`);
}
