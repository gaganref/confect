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
 * closed. The schemas known to reach it unfold a fresh suspension on every
 * level: `Schema.flip` or `Schema.toEncoded` of a recursive schema whose
 * recursion runs through an encoding.
 */
const suspendLimit = 1_000;

/**
 * Whether a secret node is reachable from `root`, through structs, records
 * (keys and values), arrays, tuples, unions, the type parameters of a
 * declaration such as `Option`, suspended schemas, and every schema in a node's
 * encoding chain. A secret that an encoding decodes into a plain type, such as
 * `Schema.decodeTo` of a secret into a string, is still a secret on the wire,
 * and so is a `Schema.Redacted` in the middle of a chain.
 *
 * Reachability does not depend on the path, so each node is visited once. That
 * ends every recursive schema whose nodes repeat, including the forms
 * `SchemaAST.toType` derives, which it memoizes as their own fixed points.
 *
 * Effect derives a fresh suspension for each `SchemaAST.toType` and
 * `SchemaAST.flip` of one, so `Schema.encodeKeys`, `Schema.encode` and
 * `Schema.catchEncoding`, whose links hold `toEncoded` of the schema they wrap,
 * unfold a recursive schema into new nodes on every level. The walk skips a
 * suspension that is `toType` or `toEncoded` of a suspension it has already
 * visited: those copy the declarations of the visited one, `toType` those of
 * its decoded side and `toEncoded` those of its last links, so any secret
 * beneath the copy is reached beneath the original. The order of the walk does
 * not matter: in the chains those combinators unfold, each level's suspension
 * is `toEncoded` of the one before, so once the walk has visited one suspension
 * of a chain, the next is a copy of it.
 */
const reachesSecret = (root: SchemaAST.AST): boolean => {
  const visited = new Set<SchemaAST.AST>();
  const copies = new Set<SchemaAST.AST>();
  // A work list rather than recursion, so a deep schema cannot overflow the
  // stack.
  const pending: Array<SchemaAST.AST> = [root];
  let unfolded = 0;
  for (let ast = pending.pop(); ast !== undefined; ast = pending.pop()) {
    if (isSecretNode(ast)) return true;
    if (visited.has(ast) || copies.has(ast)) continue;
    visited.add(ast);
    if (ast._tag === "Suspend") {
      unfolded += 1;
      if (unfolded > suspendLimit) return true;
      copies.add(SchemaAST.toType(ast));
      copies.add(SchemaAST.toEncoded(ast));
    }
    pending.push(...Array.map(ast.encoding ?? [], (link) => link.to));
    pending.push(...children(ast));
  }
  return false;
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

const reaches = new WeakMap<SchemaAST.AST, boolean>();

/**
 * Whether a schema's AST holds a secret anywhere beneath it. Four users read
 * this one walk: a Convex function's side, which then registers no Convex
 * validator and is checked by Confect; a route, which then refuses the spec;
 * codegen's secret policy for the test kernel; and the test kernel's artifact
 * redaction. It walks a schema without a suspension whole, at any size. It
 * reads a schema whose walk unfolds more than 1,000 suspensions as holding a
 * secret: one with more than 1,000 distinct suspensions, or `Schema.flip` of a
 * recursive schema whose recursion runs through an encoding, which unfolds a
 * fresh suspension on every level.
 */
export const hasSecret = (ast: SchemaAST.AST): boolean => {
  let found = reaches.get(ast);
  if (found === undefined) {
    found = reachesSecret(ast);
    reaches.set(ast, found);
  }
  return found;
};
