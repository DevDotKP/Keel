// CSV and JSON export of one ledger. Shared by /api/export (active ledger) and the
// Past cycles export (an archived ledger), so both neutralise spreadsheet formulas.
import type { Transaction } from '$lib/types';

export interface ExportRow {
	date: string;
	category: string;
	description: string;
	amount_rs: string;
	type: string;
}

/** SEC-08: a text cell that starts with = + - @ (or tab, CR) runs as a formula in Excel and Sheets. */
export function neutraliseFormula(value: string): string {
	return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function textCell(value: string): string {
	return `"${neutraliseFormula(value).replace(/"/g, '""')}"`;
}

export async function loadExportRows(db: D1Database, accountId: string): Promise<ExportRow[]> {
	const { results } = await db
		.prepare(
			`SELECT t.*, c.name as category_name
			 FROM transactions t
			 LEFT JOIN categories c ON t.category_id = c.id
			 WHERE t.account_id = ? AND t.deleted_at IS NULL
			 ORDER BY t.occurred_at DESC`
		)
		.bind(accountId)
		.all<Transaction & { category_name: string }>();

	return (results ?? []).map((tx) => ({
		date: tx.occurred_at.slice(0, 10),
		category: tx.category_name || 'Uncategorized',
		description: tx.description,
		amount_rs: (Math.abs(tx.amount_paise) / 100).toFixed(2),
		type: tx.amount_paise >= 0 ? 'Income' : 'Expense'
	}));
}

export function buildCsv(rows: ExportRow[]): string {
	return [
		['Date', 'Category', 'Description', 'Amount (₹)', 'Type'].join(','),
		...rows.map((row) =>
			[row.date, textCell(row.category), textCell(row.description), row.amount_rs, row.type].join(',')
		)
	].join('\n');
}

/** CSV for one ledger. */
export async function exportCsv(db: D1Database, accountId: string): Promise<string> {
	return buildCsv(await loadExportRows(db, accountId));
}
