import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { safeNext } from '$lib/server/google-oauth';

export const load: PageServerLoad = async ({ locals, url }) => {
	if (locals.userId) throw redirect(302, '/');

	// error values: 'oauth' | 'cancelled' | 'expired' | 'conflict' | 'password_account' | 'unverified' | 'invalid'
	return {
		error: url.searchParams.get('error'),
		// Sanitised here so neither the Google button nor proceed() can be
		// turned into an open redirect ("//host" or "/\host").
		next: url.searchParams.has('next') ? safeNext(url.searchParams.get('next')) : null
	};
};
