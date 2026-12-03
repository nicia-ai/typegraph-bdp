import {
  defineEdge,
  defineGraph,
  defineNode,
  type Store,
} from "@nicia-ai/typegraph";
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import { z } from "zod";

export const Person = defineNode("Person", {
  schema: z.object({
    name: z.string().min(1),
    email: z.email(),
    age: z.int().min(0).optional(),
    status: z.enum(["active", "away"]),
    nickname: z.string().nullable(),
    tags: z.array(z.string()).max(5),
    profile: z.strictObject({
      bio: z.string(),
      links: z.array(z.url()).optional(),
    }),
  }),
  description: "Someone on a team",
});
const Team = defineNode("Team", { schema: z.object({ title: z.string() }) });
const memberOf = defineEdge("memberOf", {
  schema: z.object({ role: z.enum(["lead", "member"]), since: z.int() }),
});
const knows = defineEdge("knows", { schema: z.object({}) });
export const graph = defineGraph({
  id: "graph_scope_test",
  nodes: { Person: { type: Person }, Team: { type: Team } },
  edges: {
    memberOf: { type: memberOf, from: [Person], to: [Team] },
    knows: { type: knows, from: [Person], to: [Person] },
  },
});

type PersonProps = z.input<typeof Person.schema>;

export const person = (name: string): PersonProps => ({
  name,
  email: `${name}@example.test`,
  status: "active" as const,
  nickname: null,
  tags: ["graph"],
  profile: { bio: `${name} works here` },
});

export type GraphStore = Store<typeof graph>;

export const openSqliteGraph = (): Promise<GraphStore> =>
  createLocalSqliteStore(graph, { fulltext: false });

// Two people, a team, a membership and an acquaintance.
export async function seeded(
  open: () => Promise<GraphStore>,
): Promise<GraphStore> {
  const store = await open();
  await store.nodes.Person.create(person("alice"), { id: "alice" });
  await store.nodes.Person.create(
    { ...person("bob"), age: 41, nickname: "B" },
    { id: "bob" },
  );
  await store.nodes.Team.create({ title: "Graph" }, { id: "graph" });
  await store.edges.memberOf.create(
    { kind: "Person", id: "alice" },
    { kind: "Team", id: "graph" },
    { role: "lead", since: 2024 },
    { id: "m1" },
  );
  await store.edges.knows.create(
    { kind: "Person", id: "alice" },
    { kind: "Person", id: "bob" },
    {},
    { id: "k1" },
  );
  return store;
}
