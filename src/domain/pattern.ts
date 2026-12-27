import {
  assertNever,
  err,
  ok,
  requireDefined,
  type Result,
} from "../result.ts";

// Caller-supplied patterns, matched against a whole text in time linear in it.
// The native engine backtracks, so it only tests single characters; a set of
// states walks the text once.

export type Matcher = (text: string) => boolean;

// Bounds the states one pattern expands to, and so the work per character.
const MAX_INSTRUCTIONS = 2000;
const MAX_REPETITION = 1000;

type Accepts = (character: string) => boolean;
type Node =
  | Readonly<{ kind: "character"; accepts: Accepts }>
  | Readonly<{ kind: "sequence" | "choice"; items: ReadonlyArray<Node> }>
  | Readonly<{ kind: "repeat"; item: Node; min: number; max: number }>;

type Instruction =
  | Readonly<{ kind: "character"; accepts: Accepts }>
  | Readonly<{ kind: "fork"; targets: ReadonlyArray<number> }>
  | Readonly<{ kind: "match" }>;

const literal = (character: string): Node => ({
  kind: "character",
  accepts: (candidate) => candidate === character,
});
const ANYTHING: Node = { kind: "character", accepts: () => true };

// `*` matches any run and `?` one character. A backslash takes the next
// character literally, and every other character stands for itself.
export function compileGlob(pattern: string): Result<Matcher, string> {
  const items: Node[] = [];
  let quoted = false;
  for (const character of pattern) {
    if (quoted) {
      items.push(literal(character));
      quoted = false;
    } else if (character === "\\") quoted = true;
    else if (character === "*")
      items.push({ kind: "repeat", item: ANYTHING, min: 0, max: Infinity });
    else items.push(character === "?" ? ANYTHING : literal(character));
  }
  return quoted ?
      err("The pattern ends in a backslash")
    : assemble({ kind: "sequence", items });
}

// An RFC 9485 I-Regexp. It has no anchors, so `^` and `$` are characters.
export function compileRegex(pattern: string): Result<Matcher, string> {
  const parsed = parse(pattern);
  return parsed === undefined ?
      err("The pattern is not an I-Regexp")
    : assemble(parsed);
}

const SPECIAL = /[()*+.?[\\\]{|}]/u;
const ESCAPED = /[()*+\-.?[\\\]^nrt{|}]/u;
const CATEGORY =
  /^(?:L[lmotu]?|M[cen]?|N[dlo]?|P[cdefios]?|Z[lps]?|S[ckmo]?|C[cfno]?)$/u;
const CONTROLS: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
};

// A recursive descent over the RFC's grammar. Undefined means a syntax error.
function parse(pattern: string): Node | undefined {
  const source = Array.from(pattern);
  let position = 0;
  const peek = (offset = 0): string | undefined => source[position + offset];
  const accept = (character: string): boolean => {
    if (peek() !== character) return false;
    position += 1;
    return true;
  };
  const take = (): string | undefined => {
    const character = source[position];
    position += 1;
    return character;
  };

  const alternatives = (): Node | undefined => {
    const items: Node[] = [];
    do {
      const item = branch();
      if (item === undefined) return undefined;
      items.push(item);
    } while (accept("|"));
    return { kind: "choice", items };
  };
  const branch = (): Node | undefined => {
    const items: Node[] = [];
    for (
      let next = peek();
      next !== undefined && next !== "|" && next !== ")";
      next = peek()
    ) {
      const item = atom();
      const piece = item === undefined ? undefined : quantified(item);
      if (piece === undefined) return undefined;
      items.push(piece);
    }
    return { kind: "sequence", items };
  };
  const atom = (): Node | undefined => {
    const character = take();
    if (character === undefined) return undefined;
    if (character === "(") {
      const inner = alternatives();
      return accept(")") ? inner : undefined;
    }
    if (character === ".")
      return {
        kind: "character",
        accepts: (candidate) => candidate !== "\n" && candidate !== "\r",
      };
    if (character === "[") return characterClass();
    if (character === "\\") {
      const category = categoryEscape();
      if (category !== undefined)
        return { kind: "character", accepts: category };
      const single = singleEscape();
      return single === undefined ? undefined : literal(single);
    }
    return SPECIAL.test(character) ? undefined : literal(character);
  };
  const singleEscape = (): string | undefined => {
    const character = take();
    if (character === undefined || !ESCAPED.test(character)) return undefined;
    return CONTROLS[character] ?? character;
  };
  // `\p{Lu}` and `\P{Lu}`, once their backslash is read.
  const categoryEscape = (): Accepts | undefined => {
    const form = peek();
    if ((form !== "p" && form !== "P") || peek(1) !== "{") return undefined;
    const close = source.indexOf("}", position);
    const category = source.slice(position + 2, close).join("");
    if (close < 0 || !CATEGORY.test(category)) return undefined;
    position = close + 1;
    const test = new RegExp(`^\\${form}{${category}}$`, "u");
    return (character) => test.test(character);
  };
  const characterClass = (): Node | undefined => {
    const negated = accept("^");
    const members: Accepts[] = [];
    if (accept("-")) members.push((candidate) => candidate === "-");
    while (peek() !== "]") {
      if (peek() === "-" && peek(1) === "]") {
        position += 1;
        members.push((candidate) => candidate === "-");
        continue;
      }
      const member = classMember();
      if (member === undefined) return undefined;
      members.push(member);
    }
    position += 1;
    return members.length === 0 ?
        undefined
      : {
          kind: "character",
          accepts: (candidate) =>
            members.some((test) => test(candidate)) !== negated,
        };
  };
  const classMember = (): Accepts | undefined => {
    if (peek() === "\\") {
      position += 1;
      const category = categoryEscape();
      if (category !== undefined) return category;
      position -= 1;
    }
    const low = classCharacter();
    if (low === undefined) return undefined;
    if (peek() !== "-" || peek(1) === "]")
      return (candidate) => candidate === low;
    position += 1;
    const high = classCharacter();
    if (high === undefined) return undefined;
    const [from, to] = [codePoint(low), codePoint(high)];
    return from > to ? undefined : (
        (candidate) => {
          const point = codePoint(candidate);
          return point >= from && point <= to;
        }
      );
  };
  const classCharacter = (): string | undefined => {
    const character = take();
    if (character === "\\") return singleEscape();
    return character === undefined || /[-[\]]/u.test(character) ?
        undefined
      : character;
  };
  const quantified = (item: Node): Node | undefined => {
    if (accept("*")) return { kind: "repeat", item, min: 0, max: Infinity };
    if (accept("+")) return { kind: "repeat", item, min: 1, max: Infinity };
    if (accept("?")) return { kind: "repeat", item, min: 0, max: 1 };
    if (!accept("{")) return item;
    const close = source.indexOf("}", position);
    const bounds = /^(\d+)(?:(,)(\d*))?$/u.exec(
      source.slice(position, Math.max(close, position)).join(""),
    );
    if (bounds === null) return undefined;
    position = close + 1;
    const [, low = "", comma, high = ""] = bounds;
    const min = Number(low);
    const max =
      comma === undefined ? min
      : high === "" ? Infinity
      : Number(high);
    return max < min ? undefined : { kind: "repeat", item, min, max };
  };

  const root = alternatives();
  return position === source.length ? root : undefined;
}

const codePoint = (character: string): number =>
  requireDefined(character.codePointAt(0), "A character");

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
      case "character":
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
        assertNever(node);
    }
  };
  compile(root);
  emit({ kind: "match" });
  return size.exceeded ?
      err("The pattern is too large")
    : ok((text) => run(program, text));
}

// Every state reachable at a position is tried once.
function run(program: ReadonlyArray<Instruction>, text: string): boolean {
  const reach = (
    starts: ReadonlyArray<number>,
  ): Readonly<{ waiting: ReadonlyArray<number>; matched: boolean }> => {
    const seen = new Set<number>();
    const waiting: number[] = [];
    let matched = false;
    const stack = [...starts];
    for (let at = stack.pop(); at !== undefined; at = stack.pop()) {
      if (seen.has(at)) continue;
      seen.add(at);
      const instruction = program[at];
      if (instruction?.kind === "character") waiting.push(at);
      else if (instruction?.kind === "fork") stack.push(...instruction.targets);
      else matched ||= instruction?.kind === "match";
    }
    return { waiting, matched };
  };
  let state = reach([0]);
  for (const character of text) {
    if (state.waiting.length === 0) return false;
    state = reach(
      state.waiting.flatMap((at) => {
        const instruction = program[at];
        return (
            instruction?.kind === "character" && instruction.accepts(character)
          ) ?
            [at + 1]
          : [];
      }),
    );
  }
  return state.matched;
}
