import { z } from "zod";

import {
  type JsonValue,
  jsonValueSchema,
  RESOURCE_FIELDS,
} from "../contracts.ts";
import { type TypeTest, typeTestSchema } from "./model.ts";

// The predicate language Core filters and Stdlib queries share.

const TYPE_MATCHES = ["exact", "is-a"] as const;
export type TypeMatch = (typeof TYPE_MATCHES)[number];
export const DEFAULT_TYPE_MATCH: TypeMatch = "is-a";
const MATCH_MODES = ["substring", "glob", "regex"] as const;
type MatchMode = (typeof MATCH_MODES)[number];

// Each segment names a member, starting at the resource envelope.
export const fieldPathSchema = z
  .array(z.string())
  .min(1)
  .refine(
    ([root = ""]) => RESOURCE_FIELDS.has(root),
    "A field path starts at a field of the resource envelope",
  )
  .readonly();
type FieldPath = z.infer<typeof fieldPathSchema>;

const COMPARE_OPERATORS = ["eq", "ne", "lt", "le", "gt", "ge", "in"] as const;

export type Condition =
  | Readonly<{
      kind: "compare";
      field: FieldPath;
      op: (typeof COMPARE_OPERATORS)[number];
      value: JsonValue;
    }>
  | Readonly<{
      kind: "matches";
      field: FieldPath;
      pattern: string;
      using: MatchMode;
    }>
  | Readonly<{ kind: "has" | "missing"; field: FieldPath }>
  | Readonly<{
      kind: "contains" | "excludes";
      field: FieldPath;
      value: JsonValue;
    }>
  | Readonly<{
      kind: "contains-any";
      field: FieldPath;
      values: ReadonlyArray<JsonValue>;
    }>
  | Readonly<{
      kind: "is-type";
      type: TypeTest;
      match?: TypeMatch | undefined;
    }>
  | Readonly<{ kind: "not"; condition: Condition }>;

const conditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .strictObject({
        kind: z.literal("compare"),
        field: fieldPathSchema,
        op: z.enum(COMPARE_OPERATORS),
        value: jsonValueSchema,
      })
      .readonly()
      .refine(
        ({ op, value }) => op !== "in" || Array.isArray(value),
        "'in' requires an array",
      ),
    z
      .strictObject({
        kind: z.literal("matches"),
        field: fieldPathSchema,
        pattern: z.string(),
        using: z.enum(MATCH_MODES),
      })
      .readonly(),
    z
      .strictObject({
        kind: z.enum(["has", "missing"]),
        field: fieldPathSchema,
      })
      .readonly(),
    z
      .strictObject({
        kind: z.enum(["contains", "excludes"]),
        field: fieldPathSchema,
        value: jsonValueSchema,
      })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("contains-any"),
        field: fieldPathSchema,
        values: z.array(jsonValueSchema).readonly(),
      })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("is-type"),
        type: typeTestSchema,
        match: z.enum(TYPE_MATCHES).optional(),
      })
      .readonly(),
    z
      .strictObject({ kind: z.literal("not"), condition: conditionSchema })
      .readonly(),
  ]),
);

export const filterSchema = z.array(conditionSchema).readonly();
export type Filter = z.infer<typeof filterSchema>;

export const sortKeySchema = z
  .strictObject({
    field: fieldPathSchema,
    direction: z.enum(["asc", "desc"]).optional(),
  })
  .readonly();
export type SortKey = z.infer<typeof sortKeySchema>;

export type EdgeDirection = "out" | "in";
export type QueryExpr =
  | Readonly<{ kind: "all" | "any"; of: ReadonlyArray<QueryExpr> }>
  | Readonly<{ kind: "not"; expr: QueryExpr }>
  | Readonly<{ kind: "cond"; condition: Condition }>
  | Readonly<{
      kind: "via";
      edge: string;
      direction?: EdgeDirection | undefined;
      where?: QueryExpr | undefined;
    }>;

export const queryExprSchema: z.ZodType<QueryExpr> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z
      .strictObject({
        kind: z.enum(["all", "any"]),
        of: z.array(queryExprSchema).readonly(),
      })
      .readonly(),
    z
      .strictObject({ kind: z.literal("not"), expr: queryExprSchema })
      .readonly(),
    z
      .strictObject({ kind: z.literal("cond"), condition: conditionSchema })
      .readonly(),
    z
      .strictObject({
        kind: z.literal("via"),
        edge: z.string(),
        direction: z.enum(["out", "in"]).optional(),
        where: queryExprSchema.optional(),
      })
      .readonly(),
  ]),
);
