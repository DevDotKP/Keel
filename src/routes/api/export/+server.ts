import { error, text } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '$lib/server/db';
import { getDefaultAccount } from '$lib/server/queries/accounts';
import { loadExportRows, buildCsv } from '$lib/server/export-csv';

export const GET: RequestHandler = async ({ platform, locals, url }) => {
	if (!locals.userId) throw error(401, 'Unauthorised');
	const db = getDb(platform);
	const format = url.searchParams.get('format') ?? 'csv';

	// Get default account
	const account = await getDefaultAccount(db, locals.householdId ?? locals.userId!);
	if (!account) throw error(404, 'No account found');

	const rows = await loadExportRows(db, account.id);

	const timestamp = new Date().toISOString().slice(0, 10);

	if (format === 'json') {
		const json = {
			exported_at: new Date().toISOString(),
			account: account.name,
			transactions: rows
		};
		return new Response(JSON.stringify(json, null, 2), {
			headers: {
				'content-type': 'application/json',
				'content-disposition': `attachment; filename="keel-export-${timestamp}.json"`
			}
		});
	}

	// CSV format
	const csv = buildCsv(rows);

	return text(csv, {
		headers: {
			'content-type': 'text/csv; charset=utf-8',
			'content-disposition': `attachment; filename="keel-export-${timestamp}.csv"`
		}
	});
};
