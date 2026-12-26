import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { D1BatchResult, D1DatabaseLike, D1PreparedStatementLike } from '../../../worker/identity/identityTypes.ts';

interface InternalStatement extends D1PreparedStatementLike {
  readonly __sql: string;
  readonly __params: SQLInputValue[];
}

export interface LocalSqliteD1 extends D1DatabaseLike {
  readonly raw: DatabaseSync;
  readonly queries: string[];
  close(): void;
  setFaultInjector(fn: ((sql: string, batchIndex?: number) => Error | null) | null): void;
  setAsyncHook(fn: ((sql: string) => Promise<void>) | null): void;
  countRows(table: string): number;
  allRows<T = Record<string, unknown>>(table: string): T[];
}

/**
 * Local SQLite integration adapter backed by Node 22's real `node:sqlite` (`DatabaseSync`).
 * - Loads the REAL `worker/db/schema.sql` with `PRAGMA foreign_keys = ON`.
 * - Enforces real SQLite UNIQUE, PRIMARY KEY, CHECK, FOREIGN KEY, and `RETURNING`.
 * - Executes `batch([...])` inside a genuine SQLite `BEGIN IMMEDIATE` ... `COMMIT` / `ROLLBACK`
 *   transaction, matching Cloudflare D1's all-or-nothing batch semantics.
 * - Supports fault injection (`setFaultInjector`) to prove transaction rollback and
 *   async interleaving hooks (`setAsyncHook`) to deterministically reproduce concurrent
 *   Worker isolate races.
 *
 * NOTE: This is a LOCAL SQLite/D1 integration harness — NOT live Cloudflare edge D1.
 */
export function createLocalSqliteD1(): LocalSqliteD1 {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  const schemaSql = readFileSync(resolve('worker/db/schema.sql'), 'utf8');
  db.exec(schemaSql);

  const queries: string[] = [];
  let faultInjector: ((sql: string, batchIndex?: number) => Error | null) | null = null;
  let asyncHook: ((sql: string) => Promise<void>) | null = null;

  const isSelectLike = (sql: string) => /^\s*SELECT\b/i.test(sql) || /\bRETURNING\b/i.test(sql);

  function executeSync(sql: string, params: SQLInputValue[]) {
    queries.push(sql);
    const stmt = db.prepare(sql);
    if (isSelectLike(sql)) {
      const results = stmt.all(...params) as Array<Record<string, unknown>>;
      return { success: true, results, meta: { changes: 0 } };
    }
    const info = stmt.run(...params);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes ?? 0) },
    };
  }

  function makeStatement(sql: string, params: SQLInputValue[] = []): InternalStatement {
    return {
      __sql: sql,
      __params: params,
      bind: (...values: unknown[]) => makeStatement(sql, values as SQLInputValue[]),
      first: async <T = Record<string, unknown>>() => {
        if (asyncHook) await asyncHook(sql);
        const err = faultInjector?.(sql);
        if (err) throw err;
        const out = executeSync(sql, params);
        return (out.results[0] as T | undefined) ?? null;
      },
      all: async <T = Record<string, unknown>>() => {
        if (asyncHook) await asyncHook(sql);
        const err = faultInjector?.(sql);
        if (err) throw err;
        const out = executeSync(sql, params);
        return { results: out.results as T[] };
      },
      run: async () => {
        if (asyncHook) await asyncHook(sql);
        const err = faultInjector?.(sql);
        if (err) throw err;
        const out = executeSync(sql, params);
        return { success: out.success, meta: out.meta };
      },
    };
  }

  return {
    raw: db,
    queries,
    prepare: (sql: string) => makeStatement(sql),
    batch: async <T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<Array<D1BatchResult<T>>> => {
      if (asyncHook) await asyncHook('BATCH_BEGIN');
      db.exec('BEGIN IMMEDIATE');
      const results: Array<D1BatchResult<T>> = [];
      try {
        for (let i = 0; i < statements.length; i++) {
          const internal = statements[i] as InternalStatement;
          const err = faultInjector?.(internal.__sql, i);
          if (err) throw err;
          const out = executeSync(internal.__sql, internal.__params);
          results.push({
            success: true,
            results: out.results as T[],
            meta: out.meta,
          });
        }
        db.exec('COMMIT');
        return results;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore if already rolled back
        }
        throw err;
      }
    },
    close: () => db.close(),
    setFaultInjector: (fn) => {
      faultInjector = fn;
    },
    setAsyncHook: (fn) => {
      asyncHook = fn;
    },
    countRows: (table: string) => {
      const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number };
      return Number(row.cnt);
    },
    allRows: <T = Record<string, unknown>>(table: string) => {
      return db.prepare(`SELECT * FROM ${table}`).all() as T[];
    },
  };
}
