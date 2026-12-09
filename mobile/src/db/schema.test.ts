/// <reference types="node" />
// The schema test runs under Node (Jest), where SQLite is built in; the app itself does not use Node.
import { DatabaseSync } from 'node:sqlite';
import { appSchema, createStatements, tableSchema } from './define';
import { schema, SCHEMA_VERSION } from './schema';

/** The statements are executed by a real SQLite engine — the one SQLCipher is built on. */
describe('the local schema', () => {
  const open = () => {
    const db = new DatabaseSync(':memory:');
    for (const statement of createStatements(schema)) db.exec(statement);
    return db;
  };

  test('creates every table and records its version', () => {
    const db = open();
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
    for (const table of schema.tables) expect(tables).toContain(table.name);
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
  });

  test('creating it twice is harmless — it runs at every start', () => {
    const db = open();
    expect(() => {
      for (const statement of createStatements(schema)) db.exec(statement);
    }).not.toThrow();
  });

  test('an outbox command cannot be written without what the platform needs to apply it once', () => {
    const db = open();
    const outbox = schema.tables.find((table) => table.name === 'outbox_commands')!;
    const required = outbox.columns.filter((column) => !column.isOptional);
    const row = Object.fromEntries(required.map((column) => [column.name, column.type === 'string' ? 'x' : 1]));
    const insert = (values: Record<string, string | number>) => {
      const names = ['id', ...Object.keys(values)];
      db.prepare(`INSERT INTO outbox_commands (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(`cmd-${Math.random()}`, ...Object.values(values));
    };
    expect(() => insert(row)).not.toThrow();
    const { idempotency_key: _missing, ...withoutKey } = row;
    expect(() => insert(withoutKey)).toThrow(/NOT NULL/);
  });

  test('refuses a schema that would not be one', () => {
    expect(() => tableSchema({ name: 'bad name', columns: [] })).toThrow();
    expect(() => tableSchema({ name: 'twice', columns: [{ name: 'a', type: 'string' }, { name: 'a', type: 'number' }] })).toThrow();
    expect(() => appSchema({ version: 0, tables: [] })).toThrow();
    const flags = appSchema({ version: 1, tables: [tableSchema({ name: 'flags', columns: [{ name: 'on', type: 'boolean' }] })] });
    const db = new DatabaseSync(':memory:');
    for (const statement of createStatements(flags)) db.exec(statement);
    expect(() => db.prepare('INSERT INTO flags (id, "on") VALUES (?, ?)').run('a', 2)).toThrow(/CHECK/);
  });
});
