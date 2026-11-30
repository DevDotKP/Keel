import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { authorise, respond, badRequest } from '$lib/server/fresh-start-api';
import { previewFreshStart } from '$lib/server/queries/fresh-start';

// Counts for the confirm screen. Read only; any household member may look.
export const GET: RequestHandler = (event) =>
	respond(async () => {
		const { db, userId, householdId } = await authorise(event, 'member');
		const startDate = event.url.searchParams.get('start_date') ?? '';
		if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return badRequest('Pick a valid start date.');
		return json(await previewFreshStart(db, { householdId, userId, startDate }));
	});
