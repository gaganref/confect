import type * as DataModel from "@confect/server/DataModel";
import * as DatabaseSchema from "@confect/server/DatabaseSchema";
import type {
  DatabaseWriterTableAccessor,
  PatchValue,
} from "@confect/server/DatabaseWriter";
import * as Table from "@confect/server/Table";
import { expectTypeOf, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

it("omits system fields from full document patch values", () => {
  type Doc = {
    readonly _id: string;
    readonly _creationTime: number;
    readonly text: string;
    readonly label?: string;
  };

  expectTypeOf<PatchValue<Doc>>().toEqualTypeOf<{
    readonly text?: string;
    readonly label?: string | undefined;
  }>();
  expectTypeOf<keyof PatchValue<Doc>>().toEqualTypeOf<"text" | "label">();
});

it("preserves patch semantics for documents without system fields", () => {
  type Fields = {
    text: string;
    label?: string;
    nested: { _id: string; _creationTime: number };
  };

  expectTypeOf<PatchValue<Fields>>().toEqualTypeOf<{
    text?: string;
    label?: string | undefined;
    nested?: { _id: string; _creationTime: number };
  }>();
});

it("preserves union members when omitting system fields", () => {
  type Doc = { _id: string; _creationTime: number } & (
    | { kind: "text"; text: string }
    | { kind: "image"; url: string; caption?: string }
  );

  expectTypeOf<PatchValue<Doc>>().toEqualTypeOf<
    | { kind?: "text"; text?: string }
    | { kind?: "image"; url?: string; caption?: string | undefined }
  >();
});

it("types encoded writes by the table's encoded document", () => {
  const notes = Table.make(() =>
    Schema.Struct({
      amount: Schema.FiniteFromString,
      tag: Schema.optionalKey(Schema.String),
    }),
  )("notes");
  const schema = DatabaseSchema.make({ notes });
  type Accessor = DatabaseWriterTableAccessor<
    DataModel.FromSchema<typeof schema>,
    "notes"
  >;
  type Id = Parameters<Accessor["replaceEncoded"]>[0];

  type Stored = DataModel.EncodedDocumentByName<
    DataModel.FromSchema<typeof schema>,
    "notes"
  >;

  const tenantRow = { amount: "001.00", tenant: "t1" };
  const write = (accessor: Accessor, id: Id, stored: Stored) => [
    accessor.insertEncoded({ amount: "001.00", tag: "draft" }),
    accessor.insertEncoded(tenantRow),
    accessor.replaceEncoded(id, tenantRow),
    accessor.replaceEncoded(id, { _id: id, amount: "1" }),
    // @ts-expect-error A decoded document is not an encoded one.
    accessor.insertEncoded({ amount: 1 }),
    // @ts-expect-error A stored row's system fields are not an insert's.
    accessor.insertEncoded(stored),
    accessor.replaceEncoded(id, stored),
    // @ts-expect-error A decoded document is not an encoded one.
    accessor.replaceEncoded(id, { amount: 1 }),
    // @ts-expect-error The encoded document is not a decoded one.
    accessor.replace(id, { amount: "1" }),
    accessor.insertEncoded({
      ...tenantRow,
      // @ts-expect-error A literal's extra column needs a declared row type.
      region: "eu",
    }),
  ];
  expectTypeOf(write).toBeFunction();
});
