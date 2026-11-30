import type { Obligation, ObligationStatus, NewObligation } from '$lib/types';

/**
 * List a user's active obligations, each annotated with whether it has been
 * settled (paid) in the given period.
 */
export async function listObligations(
	db: D1Database,
	household_id: string,
	period_id: string
): Promise<ObligationStatus[]> {
	const { results } = await db
		.prepare(
			`SELECT o.*,
			        CASE WHEN s.id IS NULL THEN 0 ELSE 1 END AS paid_flag
			 FROM obligations o
			 LEFT JOIN obligation_settlements s
			   ON s.obligation_id = o.id AND s.period_id = ?
			 WHERE o.household_id = ? AND o.deleted_at IS NULL
			 ORDER BY o.is_active DESC, o.amount_paise DESC, o.name ASC`
		)
		.bind(period_id, household_id)
		.all<Obligation & { paid_flag: number }>();

	return (results ?? []).map(({ paid_flag, ...o }) => ({ ...o, paid: paid_flag === 1 }));
}

export async function createObligation(db: D1Database, obl: NewObligation): Promise<Obligation> {
	const result = await db
		.prepare(
			`INSERT INTO obligations (user_id, household_id, name, amount_paise, category_id, cadence)
			 VALUES (?, ?, ?, ?, ?, ?) RETURNING *`
		)
		.bind(
			obl.user_id,
			obl.household_id,
			obl.name,
			obl.amount_paise,
			obl.category_id ?? null,
			obl.cadence ?? 'monthly'
		)
		.first<Obligation>();
	if (!result) throw new Error('Failed to create obligation');
	return result;
}

export async function deleteObligation(
	db: D1Database,
	id: string,
	household_id: string
): Promise<void> {
	const res = await db
		.prepare(
			"UPDATE obligations SET deleted_at = datetime('now') WHERE id = ? AND household_id = ? AND deleted_at IS NULL"
		)
		.bind(id, household_id)
		.run();
	if (!res.meta.changes) throw new Error('Obligation not found');
}

function hex16(): string {
	const b = new Uint8Array(8);
	crypto.getRandomValues(b);
	return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Settle an obligation for a period: create the expense transaction and the
 * settlement row atomically. Idempotent per period via the UNIQUE constraint.
 * The obligation's payment becomes a real ledger entry (single source of truth).
 */
export async function settleObligation(
	db: D1Database,
	id: string,
	user_id: string,
	period_id: string,
	account_id: string,
	occurred_at: string,
	household_id?: string
): Promise<void> {
	const hid = household_id ?? user_id;
	const obl = await db
		.prepare('SELECT * FROM obligations WHERE id = ? AND household_id = ? AND deleted_at IS NULL')
		.bind(id, hid)
		.first<Obligation>();
	if (!obl) throw new Error('Obligation not found');

	// Resolve the landing category: the obligation's, else Uncategorized.
	let categoryId = obl.category_id;
	if (!categoryId) {
		const uncat = await db
			.prepare(
				"SELECT id FROM categories WHERE household_id = ? AND name = 'Uncategorized' AND deleted_at IS NULL"
			)
			.bind(hid)
			.first<{ id: string }>();
		categoryId = uncat?.id ?? null;
	}
	if (!categoryId) throw new Error('No category available for obligation payment');

	// One guarded batch. The payment never carries a period id: a sealed cycle is never written
	// into (MONEY-08); Settle or the carry assigns it. The settlement row keeps the current window
	// id as the bill's "paid this cycle" key. Transaction first (settlements reference it). The loser
	// of a race inserts nothing and returns normally (DATA-14).
	const txId = hex16();
	await db.batch([
		db
			.prepare(
				`INSERT INTO transactions
				   (id, account_id, category_id, period_id, amount_paise, description, occurred_at, source, entered_by)
				 SELECT ?1, ?2, ?3, NULL, ?4, ?5, ?6, 'tap', ?7
				  WHERE NOT EXISTS (SELECT 1 FROM obligation_settlements WHERE obligation_id = ?8 AND period_id = ?9)`
			)
			.bind(txId, account_id, categoryId, -Math.abs(obl.amount_paise), obl.name, occurred_at, user_id, id, period_id),
		db
			.prepare(
				`INSERT OR IGNORE INTO obligation_settlements (obligation_id, period_id, transaction_id)
				 SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM transactions WHERE id = ?3)`
			)
			.bind(id, period_id, txId)
	]);
}

/**
 * Reverse a settlement: soft-delete the linked transaction and remove the
 * settlement row, so the obligation shows as unpaid again.
 */
export async function unsettleObligation(
	db: D1Database,
	id: string,
	period_id: string
): Promise<void> {
	const settlement = await db
		.prepare('SELECT id, transaction_id FROM obligation_settlements WHERE obligation_id = ? AND period_id = ?')
		.bind(id, period_id)
		.first<{ id: string; transaction_id: string | null }>();
	if (!settlement) return;

	const writes: D1PreparedStatement[] = [
		db.prepare('DELETE FROM obligation_settlements WHERE id = ?').bind(settlement.id)
	];
	if (settlement.transaction_id) {
		writes.push(
			db
				.prepare("UPDATE transactions SET deleted_at = datetime('now') WHERE id = ?")
				.bind(settlement.transaction_id)
		);
	}
	await db.batch(writes);
}
