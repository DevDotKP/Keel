import { text } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { authorise, respond, badRequest } from '$lib/server/fresh-start-api';
import { archivedAccountFor } from '$lib/server/queries/fresh-start';
import { exportCsv } from '$lib/server/export-csv';

// Export an archived ledger. Any household member; the id must belong to their household.
export const GET: RequestHandler = (event) =>
	respond(async () => {
		const { db, householdId } = await authorise(event, 'member');
		if ((event.url.searchParams.get('format') ?? 'csv') !== 'csv') return badRequest('Only CSV is available.');
		const accountId = await archivedAccountFor(db, householdId, event.params.id);
		const csv = await exportCsv(db, accountId);
		return text(csv, {
			headers: {
				'content-type': 'text/csv; charset=utf-8',
				'content-disposition': `attachment; filename="keel-past-cycle-${new Date().toISOString().slice(0, 10)}.csv"`
			}
		});
	});
