import * as Array from "effect/Array";
import * as SchemaAST from "effect/SchemaAST";

/**
 * Whether `ast` is a secret node: a `Schema.Redacted` declaration, which
 * `Schema.RedactedFromValue` decodes to. The declaration's own annotations name
 * it. `SchemaAST.resolve` would read the last check's annotations instead, so a
 * secret with a check, or a check and a brand, would not read as one.
 */
export const isSecretNode = (ast: SchemaAST.AST): boolean =>
  ast._tag === "Declaration" &&
  (ast.annotations?.["representation"] as { id?: unknown } | undefined)?.id ===
    "effect/schema/Redacted";

/**
 * The most suspensions one walk unfolds. A schema without a suspension never
 * reaches it, whatever its size. A recursive schema unfolds each of its
 * suspensions once, so it reaches the limit only with more than this many
 * distinct suspensions, and then reads as holding a secret: the walk fails
 * closed. The other schemas known to reach it unfold a fresh suspension on
 * every level. Each runs its recursion through links that hold `toEncoded`,
 * which `Schema.encodeKeys`, `Schema.encode` and `Schema.catchEncoding` add:
 * `Schema.flip` of such a recursion, and a recursion whose cycle runs through
 * more than `encodedSteps` such links under `Schema.toEncoded`, or through more
 * than `encodedSteps + 1` without it.
 */
const suspendLimit = 1_000;

/**
 * How many steps of `toType ∘ flip` the walk takes from a visited node to find
 * the copies it skips. `toEncoded` caches its own output, but `flip` caches
 * only its input, so each step of a chain Effect unfolds is a new node. A
 * recursion whose cycle runs through `n` links that hold `toEncoded`, such as a
 * mutual recursion with renamed keys under `Schema.toEncoded`, repeats after
 * `n` steps, so a cycle through up to this many such links ends with an exact
 * answer under `Schema.toEncoded`, and one more without it, and a longer one
 * fails closed at the suspension limit.
 */
const encodedSteps = 8;

/**
 * The walk from `root`: through structs, records (keys and values), arrays,
 * tuples, unions, the type parameters of a declaration such as `Option`,
 * suspended schemas, and every schema in a node's encoding chain. A secret that
 * an encoding decodes into a plain type, such as `Schema.decodeTo` of a secret
 * into a string, is still a secret on the wire, and so is a `Schema.Redacted`
 * in the middle of a chain.
 *
 * Reachability does not depend on the path, so each node is visited once. That
 * ends every recursive schema whose nodes repeat, including the forms
 * `SchemaAST.toType` derives, which it memoizes as their own fixed points.
 *
 * Effect allocates a fresh node for each `SchemaAST.flip` of one with a
 * suspension beneath it, so the links `Schema.encodeKeys`, `Schema.encode` and
 * `Schema.catchEncoding` hold, which are `toEncoded` (`toType ∘ flip`) of the
 * schema they wrap, unfold a recursive schema into new nodes on every level.
 * For each visited node without an encoding, the walk records as copies its
 * `toType` and its first `encodedSteps` steps of `toType ∘ flip`, and skips a
 * copy it meets later. `toType` and `flip` create no declaration, only copies
 * of those they are given: `toType` those of the node's decoded side, a step of
 * `toType ∘ flip` those at its last links, which the walk reaches from the node
 * itself. So any secret beneath a copy is reached beneath its original. A node
 * with an encoding records no copies, since its encoding can lead to nodes that
 * are already such copies.
 */
const walk = (root: SchemaAST.AST): Reachable => {
  const nodes: Array<SchemaAST.AST> = [];
  const visited = new Set<SchemaAST.AST>();
  const copies = new Set<SchemaAST.AST>();
  // Breadth first, with a node's decoded side ahead of its encoding, so the
  // decoded suspensions are visited, and their copies recorded, before their
  // `toEncoded` links unfold. A walk that took the encoding first would reach
  // the suspension limit on cycles this one answers.
  const pending: Array<SchemaAST.AST> = [root];
  let unfolded = 0;
  for (let next = 0; next < pending.length; next += 1) {
    const ast = pending[next]!;
    if (visited.has(ast)) continue;
    if (isSecretNode(ast)) {
      visited.add(ast);
      nodes.push(ast);
      continue;
    }
    if (copies.has(ast)) continue;
    visited.add(ast);
    nodes.push(ast);
    if (ast._tag === "Suspend" && (unfolded += 1) > suspendLimit)
      return { nodes, limited: true };
    // A node with an encoding gives no copies: its encoding may lead to
    // nodes whose copies a node of the walk already is.
    if (ast.encoding === undefined) {
      copies.add(SchemaAST.toType(ast));
      let encoded = ast;
      for (let step = 0; step < encodedSteps; step += 1) {
        encoded = SchemaAST.toType(SchemaAST.flip(encoded));
        copies.add(encoded);
      }
    }
    pending.push(...children(ast));
    pending.push(...Array.map(ast.encoding ?? [], (link) => link.to));
  }
  return { nodes, limited: false };
};

/**
 * The nodes directly beneath `ast` on its decoded side: a struct's property
 * types and each index signature's key and value, an array's elements, a
 * union's members, a declaration's type parameters and a suspension's schema.
 */
const children = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.AST> => {
  switch (ast._tag) {
    case "Objects":
      return [
        ...Array.map(ast.propertySignatures, (p) => p.type),
        ...Array.flatMap(ast.indexSignatures, (i) => [i.parameter, i.type]),
      ];
    case "Arrays":
      return [...ast.elements, ...ast.rest];
    case "Union":
      return ast.types;
    case "Declaration":
      return ast.typeParameters;
    case "Suspend":
      return [ast.thunk()];
    default:
      return [];
  }
};

/**
 * What the walk from a schema's AST reaches: each node it visits once, its
 * secret nodes included and not walked beneath, and whether it stopped at the
 * suspension limit.
 */
export interface Reachable {
  readonly nodes: ReadonlyArray<SchemaAST.AST>;
  readonly limited: boolean;
}

const walked = new WeakMap<SchemaAST.AST, Reachable>();

/**
 * The nodes the walk `hasSecret` reads reaches from `ast`, with its skips and
 * its suspension limit. The test kernel's redaction reads its record keys from
 * the same walk.
 */
export const reachable = (ast: SchemaAST.AST): Reachable => {
  let found = walked.get(ast);
  if (found === undefined) {
    found = walk(ast);
    walked.set(ast, found);
  }
  return found;
};

/**
 * Whether a schema's AST holds a secret anywhere beneath it. Four users read
 * this one walk: a Convex function's side, which then registers no Convex
 * validator and is checked by Confect; a route, which then refuses the spec;
 * codegen's secret policy for the test kernel; and the test kernel's artifact
 * redaction.
 *
 * It is a tripwire for the shapes honest code writes, not a guard against a
 * hand-built AST. It always ends, it walks a schema without a suspension whole
 * at any size, and it reads no realistic plain schema as holding a secret. Its
 * limits:
 *
 * - A secret is a declaration whose representation id is Effect's
 *   `effect/schema/Redacted`, as `Schema.Redacted` and
 *   `Schema.RedactedFromValue` build. A declaration that forges the id reads as
 *   a secret; a secret built without it reads as none.
 * - A schema whose walk unfolds more than 1,000 suspensions reads as holding a
 *   secret: one with more than 1,000 distinct suspensions, or a recursion
 *   through links that hold `toEncoded`, which `Schema.encodeKeys`,
 *   `Schema.encode` and `Schema.catchEncoding` add, under `Schema.flip`, or
 *   whose cycle runs through more than eight such links under
 *   `Schema.toEncoded`, or more than nine without it.
 * - A hand-built node that is, by identity, a copy Effect derived from another
 *   node of the schema is skipped, so a secret placed only beneath such a node
 *   is missed. Review catches that, as it catches any forged AST.
 */
export const hasSecret = (ast: SchemaAST.AST): boolean => {
  const { nodes, limited } = reachable(ast);
  return limited || Array.some(nodes, isSecretNode);
};
