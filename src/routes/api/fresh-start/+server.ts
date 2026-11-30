import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { authorise, respond, readJson, badRequest } from '$lib/server/fresh-start-api';
import { resetLedger } from '$lib/server/queries/fresh-start';

const Body = z.object({
	request_id: z.string().uuid(),
	start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
});

// Do the reset. Admin only; the same request_id returns the first result.
export const POST: RequestHandler = (event) =>
	respond(async () => {
		const { db, userId, householdId } = await authorise(event, 'admin');
		const body = Body.safeParse(await readJson(event.request));
		if (!body.success) return badRequest('Send a request id and a start date.');
		const result = await resetLedger(db, {
			householdId,
			userId,
			requestId: body.data.request_id,
			startDate: body.data.start_date
		});
		return json(result);
	});
