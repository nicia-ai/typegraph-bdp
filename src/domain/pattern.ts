import { err, ok, requireDefined, type Result } from "../result.ts";

// Caller-supplied patterns, matched in time linear in the text. The native
// engine backtracks, so it only checks a pattern's syntax and tests single
// characters; a set of states walks the text once.

export type Matcher = (text: string) => boolean;

// Bounds the states one pattern expands to, and so the work per character.
const MAX_INSTRUCTIONS = 2000;
const MAX_REPETITION = 1000;

type Assertion = "start" | "end" | "boundary" | "not-boundary";
type Node =
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "character"; accepts: (character: string) => boolean }>
  | Readonly<{ kind: "assert"; assertion: Assertion }>
  | Readonly<{ kind: "sequence" | "choice"; items: ReadonlyArray<Node> }>
  | Readonly<{
      kind: "repeat";
      item: Node;
      min: number;
      max: number;
    }>;

type Instruction =
  | Readonly<{ kind: "character"; accepts: (character: string) => boolean }>
  | Readonly<{ kind: "assert"; assertion: Assertion }>
  | Readonly<{ kind: "fork"; targets: ReadonlyArray<number> }>
  | Readonly<{ kind: "match" }>;

// A regular expression in ECMAScript's Unicode syntax, found anywhere in the
// text. Backreferences and lookaround need backtracking and are refused.
export function compileRegex(pattern: string): Result<Matcher, string> {
  try {
    new RegExp(pattern, "u");
  } catch {
    return err("The pattern is not a regular expression");
  }
  const parsed = parse(pattern);
  return parsed.ok ? assemble(parsed.value) : parsed;
}

// `*` matches any run, `?` one character, and `[a-z]` or `[!a-z]` a class. A
// backslash takes the next character literally. The whole text must match.
export function compileGlob(pattern: string): Result<Matcher, string> {
  const characters = Array.from(pattern);
  const items: Node[] = [{ kind: "assert", assertion: "start" }];
  for (let index = 0; index < characters.length; index++) {
    const character = requireDefined(characters[index], "A glob character");
    if (character === "*")
      items.push({
        kind: "repeat",
        item: { kind: "character", accepts: () => true },
        min: 0,
        max: Infinity,
      });
    else if (character === "?")
      items.push({ kind: "character", accepts: () => true });
    else if (character === "\\") {
      index += 1;
      const escaped = characters[index];
      if (escaped === undefined) return err("The pattern ends in a backslash");
      items.push(literal(escaped));
    } else if (character === "[") {
      const negated = characters[index + 1] === "!";
      const from = index + (negated ? 2 : 1);
      const close = characters.indexOf("]", from + 1);
      if (close < 0) return err("The pattern leaves a class open");
      const body = characters
        .slice(from, close)
        .map((item) => (item === "-" ? item : escapeInClass(item)))
        .join("");
      const accepts = singleCharacter(`[${negated ? "^" : ""}${body}]`);
      if (accepts === undefined) return err("The pattern has an invalid class");
      items.push({ kind: "character", accepts });
      index = close;
    } else items.push(literal(character));
  }
  items.push({ kind: "assert", assertion: "end" });
  return assemble({ kind: "sequence", items });
}

const escapeInClass = (character: string): string =>
  /[\\\]^[]/u.test(character) ? `\\${character}` : character;

const literal = (character: string): Node => ({
  kind: "character",
  accepts: (candidate) => candidate === character,
});

function singleCharacter(
  source: string,
): ((character: string) => boolean) | undefined {
  try {
    const test = new RegExp(`^${source}$`, "su");
    return (character) => test.test(character);
  } catch {
    return undefined;
  }
}

// Parses a pattern the native engine has already accepted, so only structure
// is read here and every character class goes to the native engine whole.
function parse(pattern: string): Result<Node, string> {
  const source = Array.from(pattern);
  let position = 0;
  let unsupported: string | undefined;
  const peek = (offset = 0): string | undefined => source[position + offset];
  const take = (): string => {
    const character = requireDefined(source[position], "A pattern character");
    position += 1;
    return character;
  };
  const takeThrough = (close: string): string => {
    let text = "";
    for (;;) {
      const character = take();
      text += character;
      if (character === "\\") text += take();
      else if (character === close) return text;
    }
  };
  const alternatives = (): Node => {
    const items = [sequence()];
    while (peek() === "|") {
      take();
      items.push(sequence());
    }
    return items.length === 1 ?
        requireDefined(items[0], "An alternative")
      : { kind: "choice", items };
  };
  const sequence = (): Node => {
    const items: Node[] = [];
    for (
      let next = peek();
      next !== undefined && next !== "|" && next !== ")";
      next = peek()
    )
      items.push(quantified(atom()));
    return { kind: "sequence", items };
  };
  const atom = (): Node => {
    const character = take();
    switch (character) {
      case "^":
        return { kind: "assert", assertion: "start" };
      case "$":
        return { kind: "assert", assertion: "end" };
      case ".":
        return {
          kind: "character",
          accepts: (candidate) => !/[\n\r\u2028\u2029]/u.test(candidate),
        };
      case "(":
        return group();
      case "[":
        return characterClass(`[${takeThrough("]")}`);
      case "\\":
        return escape();
      default:
        return literal(character);
    }
  };
  const characterClass = (text: string): Node => ({
    kind: "character",
    accepts: requireDefined(singleCharacter(text), "A valid character class"),
  });
  const group = (): Node => {
    if (peek() === "?") {
      take();
      const form = take();
      if (form === "<" && peek() !== "=" && peek() !== "!") takeThrough(">");
      else if (form !== ":")
        unsupported ??= "Lookaround and inline flags are not supported";
    }
    const item = alternatives();
    // A group this cannot read was already refused; its close still ends it.
    take();
    return item;
  };
  const escape = (): Node => {
    const character = take();
    if (character === "b") return { kind: "assert", assertion: "boundary" };
    if (character === "B") return { kind: "assert", assertion: "not-boundary" };
    if (/[1-9k]/u.test(character)) {
      unsupported ??= "Backreferences are not supported";
      return { kind: "empty" };
    }
    let text = `\\${character}`;
    if (/[pPu]/u.test(character) && peek() === "{") text += takeThrough("}");
    else if (character === "u") {
      text += take() + take() + take() + take();
      // A surrogate pair written as two escapes is one character.
      if (
        /^\\u[dD][89abAB]/u.test(text) &&
        peek() === "\\" &&
        peek(1) === "u" &&
        /[dD]/u.test(peek(2) ?? "") &&
        /[c-fC-F]/u.test(peek(3) ?? "")
      )
        text += Array.from({ length: 6 }, take).join("");
    } else if (character === "x") text += take() + take();
    else if (character === "c") text += take();
    return characterClass(text);
  };
  const quantified = (item: Node): Node => {
    const bounds = quantifier();
    if (bounds === undefined) return item;
    // Laziness changes which match is found first, never whether one exists.
    if (peek() === "?") take();
    return { kind: "repeat", item, ...bounds };
  };
  const quantifier = (): Readonly<{ min: number; max: number }> | undefined => {
    switch (peek()) {
      case "*":
        take();
        return { min: 0, max: Infinity };
      case "+":
        take();
        return { min: 1, max: Infinity };
      case "?":
        take();
        return { min: 0, max: 1 };
      case "{": {
        take();
        const [low = "", high] = takeThrough("}").slice(0, -1).split(",");
        const min = Number(low);
        return {
          min,
          max:
            high === undefined ? min
            : high === "" ? Infinity
            : Number(high),
        };
      }
      case undefined:
      default:
        return undefined;
    }
  };
  const root = alternatives();
  return unsupported === undefined ? ok(root) : err(unsupported);
}

function assemble(root: Node): Result<Matcher, string> {
  const program: Instruction[] = [];
  const size = { exceeded: false };
  const emit = (instruction: Instruction): number => {
    if (program.length >= MAX_INSTRUCTIONS) size.exceeded = true;
    else program.push(instruction);
    return program.length - 1;
  };
  const reserve = (): ((targets: ReadonlyArray<number>) => void) => {
    const at = emit({ kind: "fork", targets: [] });
    return (targets) => {
      program[at] = { kind: "fork", targets };
    };
  };
  const compile = (node: Node): void => {
    if (size.exceeded) return;
    switch (node.kind) {
      case "empty":
        return;
      case "character":
      case "assert":
        emit(node);
        return;
      case "sequence":
        node.items.forEach(compile);
        return;
      case "choice": {
        const fork = reserve();
        const starts: number[] = [];
        const exits = node.items.map((item) => {
          starts.push(program.length);
          compile(item);
          return reserve();
        });
        fork(starts);
        for (const exit of exits) exit([program.length]);
        return;
      }
      case "repeat": {
        const { item, min, max } = node;
        if (
          min > MAX_REPETITION ||
          (max > MAX_REPETITION && max !== Infinity)
        ) {
          size.exceeded = true;
          return;
        }
        for (let count = 0; count < min; count++) compile(item);
        if (max === Infinity) {
          const loop = program.length;
          const fork = reserve();
          compile(item);
          reserve()([loop]);
          fork([loop + 1, program.length]);
          return;
        }
        const exits = Array.from({ length: max - min }, () => {
          const at = program.length;
          const fork = reserve();
          compile(item);
          return (): void => {
            fork([at + 1, program.length]);
          };
        });
        for (const exit of exits) exit();
        return;
      }
      default:
        return;
    }
  };
  compile(root);
  emit({ kind: "match" });
  return size.exceeded ?
      err("The pattern is too large")
    : ok((text) => run(program, Array.from(text)));
}

const isWord = (character: string | undefined): boolean =>
  character !== undefined && /\w/u.test(character);

function holds(
  assertion: Assertion,
  text: ReadonlyArray<string>,
  position: number,
): boolean {
  switch (assertion) {
    case "start":
      return position === 0;
    case "end":
      return position === text.length;
    case "boundary":
    case "not-boundary": {
      const boundary = isWord(text[position - 1]) !== isWord(text[position]);
      return boundary === (assertion === "boundary");
    }
    default:
      return false;
  }
}

// Every state reachable at a position is tried once, and a new attempt starts
// at each position, so the first match anywhere ends the walk.
function run(
  program: ReadonlyArray<Instruction>,
  text: ReadonlyArray<string>,
): boolean {
  let states: ReadonlyArray<number> = [];
  for (let position = 0; position <= text.length; position++) {
    const seen = new Set<number>();
    const waiting: number[] = [];
    const stack = [0, ...states.toReversed()];
    for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
      if (seen.has(at)) continue;
      seen.add(at);
      const instruction = program[at];
      if (instruction === undefined) continue;
      if (instruction.kind === "match") return true;
      if (instruction.kind === "character") waiting.push(at);
      else if (instruction.kind === "fork") stack.push(...instruction.targets);
      else if (holds(instruction.assertion, text, position)) stack.push(at + 1);
    }
    const character = text[position];
    if (character === undefined) return false;
    states = waiting.flatMap((at) => {
      const instruction = program[at];
      return (
          instruction?.kind === "character" && instruction.accepts(character)
        ) ?
          [at + 1]
        : [];
    });
  }
  return false;
}
