import { redirect, error } from '@sveltejs/kit';
import { dev } from '$app/environment';
import type { RequestHandler } from './$types';
import { OAUTH_STATE_COOKIE } from '$lib/server/auth';
import { buildAuthUrl, googleConfig, newFlow, OAUTH_COOKIE_PATH } from '$lib/server/google-oauth';

const STATE_TTL = 10 * 60; // 10 minutes

export const GET: RequestHandler = async ({ platform, url, cookies }) => {
	const clientId = platform?.env?.GOOGLE_CLIENT_ID;
	const clientSecret = platform?.env?.GOOGLE_CLIENT_SECRET;
	if (!clientId || !clientSecret) {
		throw error(503, 'Google sign-in is not configured on this deployment.');
	}

	// state, nonce and PKCE verifier stay server-side in an httpOnly cookie
	// scoped to the Google routes. Only state, nonce and the verifier's hash go
	// to Google.
	const flow = newFlow(url.searchParams.get('next'));
	cookies.set(OAUTH_STATE_COOKIE, JSON.stringify(flow), {
		path: OAUTH_COOKIE_PATH,
		httpOnly: true,
		secure: !dev,
		sameSite: 'lax',
		maxAge: STATE_TTL
	});

	// Google rejects any redirect URI not registered on the OAuth client, so
	// building it from the request origin cannot redirect anywhere unregistered.
	const redirectUri = `${url.origin}/api/auth/google/callback`;
	const authUrl = await buildAuthUrl(googleConfig(clientId, clientSecret), redirectUri, flow);
	throw redirect(302, authUrl.href);
};
