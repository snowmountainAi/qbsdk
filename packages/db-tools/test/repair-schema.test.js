import { test } from "node:test";
import assert from "node:assert/strict";
import { repairSchemaSource, builderName, SchemaRepairError } from "../bin/lib/repair-schema.js";

// Shaped like drizzle-kit 0.31 pull output.
const PULLED = `import { pgTable, foreignKey, uuid, text, type AnyPgColumn } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"

export const users = pgTable("users", {
	id: uuid().primaryKey().notNull(),
	// TODO: failed to parse database type 'citext'
	email: unknown("email").notNull(),
	// TODO: failed to parse database type 'citext'
	aliases: unknown("aliases").array(),
	managerId: uuid("manager_id").references((): AnyPgColumn => users.id),
});

export const templates = pgTable("templates", {
	id: uuid().primaryKey().notNull(),
	activeVersionId: uuid("active_version_id"),
}, (table) => [
	foreignKey({
			columns: [table.activeVersionId],
			foreignColumns: [templateVersions.id],
			name: "templates_active_version_id_fkey"
		}),
]);

export const templateVersions = pgTable("template_versions", {
	id: uuid().primaryKey().notNull(),
	templateId: uuid("template_id").notNull().references(() => templates.id),
	ownerId: uuid("owner_id").references(() => users.id),
}, (table) => [
	foreignKey({
			columns: [table.templateId],
			foreignColumns: [templates.id],
			name: "template_versions_template_id_fkey"
		}),
]);

export const notes = pgTable("notes", {
	id: uuid().primaryKey().notNull(),
	userId: uuid("user_id").references(() => users.id),
	body: text(),
});
`;

test("builder names", () => {
  assert.equal(builderName("citext"), "qbCitext");
  assert.equal(builderName("public.ltree"), "qbPublicLtree");
  assert.equal(builderName("vector(1536)"), "qbVector1536");
});

test("unknown columns become customType builders", () => {
  const { out, counts } = repairSchemaSource(PULLED);
  assert.equal(counts.unknownColumns, 2);
  assert.equal(counts.buildersAdded, 1);
  assert.match(out, /email: qbCitext\("email"\)\.notNull\(\)/);
  assert.match(out, /aliases: qbCitext\("aliases"\)\.array\(\)/);
  assert.match(out, /^const qbCitext = customType<\{ data: string; driverData: string \}>\(\{ dataType\(\) \{ return "citext"; \} \}\);$/m);
  assert.doesNotMatch(out, /\bunknown\(/);
  assert.doesNotMatch(out, /TODO: failed to parse/);
  // The builder is defined after the imports and before the first table.
  assert.ok(out.indexOf("const qbCitext") > out.indexOf('from "drizzle-orm"'));
  assert.ok(out.indexOf("const qbCitext") < out.indexOf("export const users"));
});

test("tables in a foreign-key cycle are typed, others are not", () => {
  const { out, counts } = repairSchemaSource(PULLED);
  assert.equal(counts.cycleCallbacksTyped, 2);
  assert.match(out, /pgTable\("templates",[\s\S]*?\}, \(table\): PgTableExtraConfigValue\[\] => \[/);
  assert.match(out, /pgTable\("template_versions",[\s\S]*?\}, \(table\): PgTableExtraConfigValue\[\] => \[/);
  // In-cycle reference is annotated; the reference to users (not in this cycle) is not.
  assert.match(out, /templateId: uuid\("template_id"\)\.notNull\(\)\.references\(\(\): AnyPgColumn => templates\.id\)/);
  assert.match(out, /ownerId: uuid\("owner_id"\)\.references\(\(\) => users\.id\)/);
  assert.match(out, /userId: uuid\("user_id"\)\.references\(\(\) => users\.id\)/);
  // users only references itself in a column, which drizzle-kit already annotates.
  assert.match(out, /managerId: uuid\("manager_id"\)\.references\(\(\): AnyPgColumn => users\.id\)/);
});

test("imports are added once", () => {
  const { out } = repairSchemaSource(PULLED);
  const line = out.split("\n")[0];
  assert.equal(line, 'import { pgTable, foreignKey, uuid, text, type AnyPgColumn, customType, type PgTableExtraConfigValue } from "drizzle-orm/pg-core"');
});

test("running twice changes nothing", () => {
  const once = repairSchemaSource(PULLED).out;
  const twice = repairSchemaSource(once);
  assert.equal(twice.changed, false);
  assert.equal(twice.out, once);
});

test("a clean schema is left alone", () => {
  const clean = `import { pgTable, uuid } from "drizzle-orm/pg-core"\n\nexport const a = pgTable("a", {\n\tid: uuid().primaryKey(),\n});\n`;
  const r = repairSchemaSource(clean);
  assert.equal(r.changed, false);
});

test("unknown( without a type comment fails loudly", () => {
  const bad = `import { pgTable } from "drizzle-orm/pg-core"\n\nexport const a = pgTable("a", {\n\tx: unknown("x"),\n});\n`;
  assert.throws(() => repairSchemaSource(bad), SchemaRepairError);
});

test("an empty-string default drizzle-kit wrote as .default(') is closed", () => {
  const src = `import { pgTable, text } from "drizzle-orm/pg-core"

export const ticketMessages = pgTable("ticket_messages", {
	body: text().default(').notNull(),
	note: text().default('it\\'s'),
	paren: text().default(')'),
	empty: text().default(''),
});
`;
  const { out, counts, changed } = repairSchemaSource(src);
  assert.equal(changed, true);
  assert.equal(counts.emptyStringDefaults, 1);
  assert.ok(out.includes("body: text().default('').notNull(),"));
  assert.ok(out.includes("note: text().default('it\\'s'),"));
  assert.ok(out.includes("paren: text().default(')'),"));
  assert.ok(out.includes("empty: text().default(''),"));
  assert.equal(repairSchemaSource(out).changed, false);
});
