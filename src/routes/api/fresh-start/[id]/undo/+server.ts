import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { authorise, respond } from '$lib/server/fresh-start-api';
import { undoFreshStart } from '$lib/server/queries/fresh-start';

export const POST: RequestHandler = (event) =>
	respond(async () => {
		const { db, householdId } = await authorise(event, 'admin');
		return json(await undoFreshStart(db, { householdId, freshStartId: event.params.id }));
	});
