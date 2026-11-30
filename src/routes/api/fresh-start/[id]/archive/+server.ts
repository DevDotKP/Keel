import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { authorise, respond, readJson, badRequest } from '$lib/server/fresh-start-api';
import { purgeArchive } from '$lib/server/queries/fresh-start';

const Body = z.object({ confirm: z.literal(true) });

// Permanent delete of one archived ledger. Admin only, explicit confirm.
export const DELETE: RequestHandler = (event) =>
	respond(async () => {
		const { db, householdId } = await authorise(event, 'admin');
		const body = Body.safeParse(await readJson(event.request));
		if (!body.success) return badRequest('Confirm to delete this archive for good.');
		return json(await purgeArchive(db, { householdId, freshStartId: event.params.id }));
	});
