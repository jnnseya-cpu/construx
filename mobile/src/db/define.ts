/**
 * The local schema as data, and the SQL that creates it.
 *
 * The store is SQLite under SQLCipher through `@op-engineering/op-sqlite` —
 * §A3's requirement that project evidence is encrypted at rest with a
 * device-bound key, and the reason `app.config.ts` installs that library.
 * The schema was first written against WatermelonDB's `appSchema` and
 * `tableSchema`, which was never a dependency and whose SQLite adapter cannot
 * open a SQLCipher database. The shape is kept — a table is a name and its
 * columns — and turned into plain SQL here, so the declaration in `schema.ts`
 * is what the device actually creates, on the encrypted store.
 */

export type ColumnType = 'string' | 'number' | 'boolean';

export type Column = { name: string; type: ColumnType; isOptional?: boolean; isIndexed?: boolean };

export type TableSchema = { name: string; columns: Column[] };

export type AppSchema = { version: number; tables: TableSchema[] };

const IDENTIFIER = /^[a-z][a-z0-9_]*$/;

export function tableSchema(table: TableSchema): TableSchema {
  if (!IDENTIFIER.test(table.name)) throw new Error(`"${table.name}" is not a table name this schema allows`);
  const seen = new Set<string>(['id']);
  for (const column of table.columns) {
    if (!IDENTIFIER.test(column.name)) throw new Error(`"${table.name}.${column.name}" is not a column name this schema allows`);
    if (seen.has(column.name)) throw new Error(`"${table.name}.${column.name}" is declared twice`);
    seen.add(column.name);
  }
  return table;
}

export function appSchema(schema: AppSchema): AppSchema {
  if (!Number.isInteger(schema.version) || schema.version < 1) throw new Error('A schema version is a whole number from 1');
  const names = new Set<string>();
  for (const table of schema.tables) {
    if (names.has(table.name)) throw new Error(`Table "${table.name}" is declared twice`);
    names.add(table.name);
  }
  return schema;
}

const SQL_TYPE: Record<ColumnType, string> = { string: 'TEXT', number: 'REAL', boolean: 'INTEGER' };

/** Quoted, so a column that happens to be an SQL word (`on`, `order`, `group`) is still a column. */
const quote = (identifier: string) => `"${identifier}"`;

/**
 * The statements that create the schema, in order: each table with a text
 * primary key (the client-minted id, §13.5), each indexed column's index, and
 * the schema version, which a later version's forward-only migration reads.
 */
export function createStatements(schema: AppSchema): string[] {
  const statements: string[] = [];
  for (const table of schema.tables) {
    const columns = table.columns.map((column) => {
      const nullable = column.isOptional ? '' : ' NOT NULL';
      const check = column.type === 'boolean' ? ` CHECK (${quote(column.name)} IN (0, 1))` : '';
      return `${quote(column.name)} ${SQL_TYPE[column.type]}${nullable}${check}`;
    });
    statements.push(`CREATE TABLE IF NOT EXISTS ${quote(table.name)} ("id" TEXT PRIMARY KEY NOT NULL, ${columns.join(', ')})`);
    for (const column of table.columns.filter((entry) => entry.isIndexed)) {
      statements.push(`CREATE INDEX IF NOT EXISTS ${quote(`${table.name}_${column.name}`)} ON ${quote(table.name)} (${quote(column.name)})`);
    }
  }
  statements.push(`PRAGMA user_version = ${schema.version}`);
  return statements;
}
