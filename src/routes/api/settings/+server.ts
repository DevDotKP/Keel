import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { z } from 'zod';
import { getDb } from '$lib/server/db';
import { INDIAN_STATES } from '$lib/holidays';
import { dismissWelcomeBack } from '$lib/server/queries/fresh-start';
import type { Settings } from '$lib/types';

const PatchSettingsSchema = z.object({
	harbour_cadence: z.enum(['weekly', 'fortnightly', 'monthly']).optional(),
	harbour_day: z.string().optional(),
	harbour_notify_at: z.string().regex(/^\d{2}:\d{2}$/).optional(),
	cycle_budget_paise: z.number().int().min(0).optional(),
	home_state: z.enum(INDIAN_STATES).nullable().optional(),
	show_portfolio: z.union([z.literal(0), z.literal(1)]).optional(),
	budget_rollover: z.enum(['fresh', 'surplus', 'deficit']).optional(),
	notify_harbour: z.union([z.literal(0), z.literal(1)]).optional(),
	notify_partner: z.union([z.literal(0), z.literal(1)]).optional(),
	// The client only says "dismissed"; the server sets the timestamp.
	welcome_back_dismissed: z.literal(true).optional()
});

export const GET: RequestHandler = async ({ platform, locals }) => {
	if (!locals.userId) throw error(401, 'Unauthorised');
	const db = getDb(platform);

	const settings = await db
		.prepare('SELECT * FROM settings WHERE user_id = ? LIMIT 1')
		.bind(locals.userId)
		.first<Settings>();

	if (!settings) return json({ error: 'Settings not found' }, { status: 404 });
	return json(settings);
};

export const PATCH: RequestHandler = async ({ platform, locals, request }) => {
	if (!locals.userId) throw error(401, 'Unauthorised');
	const db = getDb(platform);
	const body = PatchSettingsSchema.safeParse(await request.json().catch(() => null));
	if (!body.success) throw error(400, 'Invalid payload');

	const updates = body.data;
	const setClauses: string[] = [];
	const bindings: unknown[] = [];

	if (updates.harbour_cadence !== undefined) {
		setClauses.push('harbour_cadence = ?');
		bindings.push(updates.harbour_cadence);
	}
	if (updates.harbour_day !== undefined) {
		setClauses.push('harbour_day = ?');
		bindings.push(updates.harbour_day);
	}
	if (updates.harbour_notify_at !== undefined) {
		setClauses.push('harbour_notify_at = ?');
		bindings.push(updates.harbour_notify_at);
	}
	if (updates.cycle_budget_paise !== undefined) {
		setClauses.push('cycle_budget_paise = ?');
		bindings.push(updates.cycle_budget_paise);
	}
	if (updates.home_state !== undefined) {
		setClauses.push('home_state = ?');
		bindings.push(updates.home_state);
	}
	if (updates.show_portfolio !== undefined) {
		setClauses.push('show_portfolio = ?');
		bindings.push(updates.show_portfolio);
	}
	if (updates.budget_rollover !== undefined) {
		setClauses.push('budget_rollover = ?');
		bindings.push(updates.budget_rollover);
	}
	if (updates.notify_harbour !== undefined) {
		setClauses.push('notify_harbour = ?');
		bindings.push(updates.notify_harbour);
	}
	if (updates.notify_partner !== undefined) {
		setClauses.push('notify_partner = ?');
		bindings.push(updates.notify_partner);
	}

	if (updates.welcome_back_dismissed) {
		await dismissWelcomeBack(db, locals.userId);
		if (setClauses.length === 0) {
			return json(await db.prepare('SELECT * FROM settings WHERE user_id = ? LIMIT 1').bind(locals.userId).first<Settings>());
		}
	}

	if (setClauses.length === 0) {
		return json({ error: 'No fields to update' }, { status: 400 });
	}

	bindings.push(locals.userId);
	const sql = `UPDATE settings SET ${setClauses.join(', ')} WHERE user_id = ?`;

	await db.prepare(sql).bind(...bindings).run();

	const updated = await db
		.prepare('SELECT * FROM settings WHERE user_id = ? LIMIT 1')
		.bind(locals.userId)
		.first<Settings>();

	return json(updated);
};
