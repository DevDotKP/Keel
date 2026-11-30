import type { LayoutServerLoad } from './$types';
import { getReadDb } from '$lib/server/db';
import { getDefaultAccount } from '$lib/server/queries/accounts';
import { isDemoUser } from '$lib/server/demo';

export const load: LayoutServerLoad = async ({ platform, locals }) => {
	const isDemo = isDemoUser(locals.userId);
	// Fresh Start ships dark: screens and links exist only when the flag is on.
	const freshStartEnabled = platform?.env?.FRESH_START_ENABLED === 'true';
	if (!locals.userId) return { currency: 'INR', isDemo, freshStartEnabled };
	try {
		const hid = locals.householdId ?? locals.userId;
		const account = await getDefaultAccount(getReadDb(platform), hid);
		return { currency: account?.currency ?? 'INR', isDemo, freshStartEnabled };
	} catch {
		return { currency: 'INR', isDemo, freshStartEnabled };
	}
};
