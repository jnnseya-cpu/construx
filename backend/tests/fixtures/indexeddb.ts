/**
 * An in-memory IndexedDB, enough of it for `frontend/lib/outbox.js`: open with
 * a version and an upgrade step, object stores keyed by a key path, read-only
 * and read-write transactions that complete after their requests, and put,
 * get, getAll, delete and clear. Requests and transactions answer
 * asynchronously, as the real one does, so code that forgets to wait for them
 * fails here too.
 *
 * Values are copied in and out (structured clone; a Blob is kept as itself,
 * since it is immutable), so a caller that mutates what it read changes nothing
 * stored — the property the real database has and the outbox relies on.
 */

type Row = Record<string, unknown>;
type Store = { keyPath: string; rows: Map<unknown, Row> };
type Database = { version: number; stores: Map<string, Store> };

const later = (run: () => void) => setTimeout(run, 0);
const copy = <T>(value: T): T => {
  if (value instanceof Blob) return value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copy) as T;
  return Object.fromEntries(Object.entries(value as Row).map(([key, inner]) => [key, copy(inner)])) as T;
};

class Request<T = unknown> {
  result: T | undefined;
  error: Error | null = null;
  onsuccess: ((event: { target: Request<T> }) => void) | null = null;
  onerror: ((event: { target: Request<T> }) => void) | null = null;
}

class ObjectStore {
  #store: Store;
  #pending: () => (failed?: Error) => void;
  #readonly: boolean;
  constructor(store: Store, readonly: boolean, pending: () => (failed?: Error) => void) {
    this.#store = store;
    this.#readonly = readonly;
    this.#pending = pending;
  }
  #answer<T>(value: () => T): Request<T> {
    const request = new Request<T>();
    const done = this.#pending();
    later(() => {
      try {
        request.result = value();
        request.onsuccess?.({ target: request });
        done();
      } catch (error) {
        request.error = error as Error;
        request.onerror?.({ target: request });
        done(request.error);
      }
    });
    return request;
  }
  #writable(): void {
    if (this.#readonly) throw new Error('ReadOnlyError: the transaction is read-only');
  }
  put(value: Row): Request<unknown> {
    this.#writable();
    const key = value[this.#store.keyPath];
    if (key === undefined) throw new Error(`DataError: no ${this.#store.keyPath} on the value`);
    const row = copy(value);
    return this.#answer<unknown>(() => {
      this.#store.rows.set(key, row);
      return key;
    });
  }
  get(key: unknown): Request<Row | undefined> {
    return this.#answer(() => copy(this.#store.rows.get(key)));
  }
  getAll(): Request<Row[]> {
    return this.#answer(() => [...this.#store.rows.values()].map(copy));
  }
  delete(key: unknown): Request<undefined> {
    this.#writable();
    return this.#answer(() => {
      this.#store.rows.delete(key);
      return undefined;
    });
  }
  clear(): Request<undefined> {
    this.#writable();
    return this.#answer(() => {
      this.#store.rows.clear();
      return undefined;
    });
  }
}

class Transaction {
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  error: Error | null = null;
  #database: Database;
  #names: string[];
  #readonly: boolean;
  #open = 0;
  #settled = false;
  constructor(database: Database, names: string[], mode: string) {
    this.#database = database;
    this.#names = names;
    this.#readonly = mode !== 'readwrite';
    // A transaction with no requests completes on its own.
    later(() => this.#maybeComplete());
  }
  objectStore(name: string): ObjectStore {
    if (!this.#names.includes(name)) throw new Error(`NotFoundError: ${name} is not in this transaction's scope`);
    const store = this.#database.stores.get(name);
    if (!store) throw new Error(`NotFoundError: no object store ${name}`);
    return new ObjectStore(store, this.#readonly, () => {
      this.#open += 1;
      return (failed?: Error) => {
        this.#open -= 1;
        if (failed && !this.#settled) {
          this.#settled = true;
          this.error = failed;
          this.onerror?.();
          return;
        }
        later(() => this.#maybeComplete());
      };
    });
  }
  #maybeComplete(): void {
    if (this.#settled || this.#open > 0) return;
    this.#settled = true;
    this.oncomplete?.();
  }
}

class Connection {
  #database: Database;
  constructor(database: Database) {
    this.#database = database;
  }
  get objectStoreNames() {
    const names = [...this.#database.stores.keys()];
    return { contains: (name: string) => names.includes(name), length: names.length };
  }
  createObjectStore(name: string, options: { keyPath: string }): void {
    this.#database.stores.set(name, { keyPath: options.keyPath, rows: new Map() });
  }
  transaction(names: string | string[], mode = 'readonly'): Transaction {
    return new Transaction(this.#database, Array.isArray(names) ? names : [names], mode);
  }
  close(): void {}
}

/** A fresh database world: set `globalThis.indexedDB = factory`; `databases` exposes what is stored, for assertions. */
export function memoryIndexedDB() {
  const databases = new Map<string, Database>();
  const factory = {
    open(name: string, version: number) {
      const request = new Request<Connection>() as Request<Connection> & { onupgradeneeded: (() => void) | null };
      request.onupgradeneeded = null;
      later(() => {
        const existing = databases.get(name) ?? { version: 0, stores: new Map() };
        databases.set(name, existing);
        request.result = new Connection(existing);
        if (version < existing.version) {
          request.error = new Error(`VersionError: ${name} is at ${existing.version}, not ${version}`);
          request.onerror?.({ target: request });
          return;
        }
        if (version > existing.version) {
          request.onupgradeneeded?.();
          existing.version = version;
        }
        request.onsuccess?.({ target: request });
      });
      return request;
    },
  };
  return { factory, databases };
}
