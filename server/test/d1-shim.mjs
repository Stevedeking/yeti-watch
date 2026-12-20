// Minimal D1-compatible shim over better-sqlite3, so we can exercise the real
// ingest + query code against live indexer data without deploying anything.
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";

export function createD1(path = ":memory:") {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");

  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    async all() {
      const stmt = db.prepare(sql);
      const results = stmt.reader ? stmt.all(...args) : (stmt.run(...args), []);
      return { results, success: true };
    },
    async first() {
      const stmt = db.prepare(sql);
      return stmt.reader ? stmt.get(...args) ?? null : (stmt.run(...args), null);
    },
    async run() {
      const info = db.prepare(sql).run(...args);
      return { success: true, meta: info };
    },
    _sql: sql,
    _args: args,
  });

  return {
    prepare: (sql) => wrap(sql),
    async batch(stmts) {
      const tx = db.transaction(() => {
        for (const s of stmts) db.prepare(s._sql).run(...s._args);
      });
      tx();
      return stmts.map(() => ({ success: true }));
    },
    exec(sql) {
      db.exec(sql);
    },
    raw: db,
  };
}

export function migrate(d1, file) {
  d1.exec(readFileSync(file, "utf8"));
}
