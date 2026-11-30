// In-memory D1 stand-in for unit tests: node:sqlite with every migration applied.
// Shape follows D1: prepare().bind().first/all/run, batch() as one transaction.
// Each call yields to the event loop first, so concurrent callers interleave.
// Code under test must bind JS time (:now), never SQL 'now', so tests control the clock.
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export interface TestDb {
	d1: D1Database;
	raw: DatabaseSync;
}

type Row = Record<string, unknown>;

function check(args: unknown[]): SQLInputValue[] {
	for (const a of args) {
		if (a === undefined) throw new Error('D1 shim: undefined bind (D1 rejects it)');
	}
	return args as SQLInputValue[];
}

const tick = () => new Promise<void>((r) => setImmediate(r));

export function makeTestDb(): TestDb {
	const raw = new DatabaseSync(':memory:');
	raw.exec('PRAGMA foreign_keys = ON');
	for (const f of readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
		raw.exec(readFileSync(`migrations/${f}`, 'utf8'));
	}

	function prepare(sql: string) {
		let args: unknown[] = [];
		// D1 caps bound parameters per statement at 100.
		const exec = () => {
			if (args.length > 100) throw new Error(`D1 shim: ${args.length} binds, limit is 100`);
			return check(args);
		};
		const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(sql);
		const stmt = {
			bind(...a: unknown[]) {
				args = a;
				return stmt;
			},
			async first<T = Row>(col?: string): Promise<T | null> {
				await tick();
				const row = raw.prepare(sql).get(...exec()) as Row | undefined;
				if (!row) return null;
				return (col ? row[col] : row) as T;
			},
			async all<T = Row>() {
				await tick();
				const results = raw.prepare(sql).all(...exec()) as T[];
				return { results, success: true, meta: {} };
			},
			async run() {
				await tick();
				const r = raw.prepare(sql).run(...exec());
				return { results: [], success: true, meta: { changes: Number(r.changes) } };
			},
			// Used by batch(): runs synchronously inside the open transaction.
			_runNow() {
				const p = raw.prepare(sql);
				if (isRead || /\bRETURNING\b/i.test(sql)) {
					return { results: p.all(...exec()), success: true, meta: {} };
				}
				const r = p.run(...exec());
				return { results: [], success: true, meta: { changes: Number(r.changes) } };
			}
		};
		return stmt;
	}

	const d1 = {
		prepare,
		async batch(stmts: { _runNow(): unknown }[]) {
			await tick();
			raw.exec('BEGIN');
			try {
				const out = stmts.map((s) => s._runNow());
				raw.exec('COMMIT');
				return out;
			} catch (e) {
				raw.exec('ROLLBACK');
				throw e;
			}
		},
		withSession() {
			return d1;
		}
	} as unknown as D1Database;

	return { d1, raw };
}
