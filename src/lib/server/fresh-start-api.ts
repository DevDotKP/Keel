// Shared plumbing for the Fresh Start routes: flag, session, household, role, error mapping.
import { json } from '@sveltejs/kit';
import { getDb } from '$lib/server/db';
import { isHouseholdAdmin, isHouseholdMember } from '$lib/server/household-admin';
import { FreshStartError } from '$lib/server/queries/fresh-start';

export interface FreshStartCtx {
	db: D1Database;
	userId: string;
	householdId: string;
}

interface EventLike {
	platform?: App.Platform;
	locals: { userId: string | null; householdId: string | null };
}

/** The household id comes from the session, never from the request. */
export async function authorise(
	event: EventLike,
	role: 'member' | 'admin',
	// Tests pass a ready database; routes leave it out.
	dbOverride?: D1Database
): Promise<FreshStartCtx> {
	// Ships dark: when the flag is off the feature does not exist.
	if (event.platform?.env?.FRESH_START_ENABLED !== 'true') throw new FreshStartError('not_found', 404, 'Not found.');
	const userId = event.locals.userId;
	if (!userId) throw new FreshStartError('unauthorised', 401, 'Sign in first.');
	const db = dbOverride ?? getDb(event.platform);
	const householdId = event.locals.householdId ?? userId;
	const ok =
		role === 'admin' ? await isHouseholdAdmin(db, userId, householdId) : await isHouseholdMember(db, userId, householdId);
	if (!ok) {
		throw new FreshStartError(
			'forbidden',
			403,
			role === 'admin' ? 'Only a household admin can do this.' : 'You are not part of this household.'
		);
	}
	return { db, userId, householdId };
}

/** Run a handler body and turn expected failures into JSON, never a 500. */
export async function respond(fn: () => Promise<Response>): Promise<Response> {
	try {
		return await fn();
	} catch (e) {
		if (e instanceof FreshStartError) {
			return json({ code: e.code, message: e.message }, { status: e.status });
		}
		throw e;
	}
}

export async function readJson(request: Request): Promise<unknown> {
	return request.json().catch(() => null);
}

export function badRequest(message: string): Response {
	return json({ code: 'bad_request', message }, { status: 400 });
}
