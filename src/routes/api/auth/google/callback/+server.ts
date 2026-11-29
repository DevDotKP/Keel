import { redirect, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getDb } from '$lib/server/db';
import { createSession, OAUTH_STATE_COOKIE } from '$lib/server/auth';
import { ensureUserSetup } from '$lib/server/bootstrap';
import {
	OAUTH_COOKIE_PATH,
	exchangeCode,
	googleConfig,
	parseFlowCookie,
	resolveGoogleUser,
	type GoogleClaims
} from '$lib/server/google-oauth';

function base64FromArrayBuffer(buf: ArrayBuffer): string {
	const bytes = new Uint8Array(buf);
	let binary = '';
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(binary);
}

// Inline the Google profile photo as a small data URL so avatars stay
// self-hosted (CSP allows data:, not external image hosts). Best-effort.
async function fetchAvatarDataUrl(url: string): Promise<string | null> {
	try {
		if (!url.startsWith('https://')) return null;
		const res = await fetch(url);
		if (!res.ok) return null;
		const type = res.headers.get('content-type') ?? 'image/jpeg';
		if (!/^image\/(png|jpeg|jpg|webp)/.test(type)) return null;
		const buf = await res.arrayBuffer();
		if (buf.byteLength > 150_000) return null;
		return `data:${type};base64,${base64FromArrayBuffer(buf)}`;
	} catch {
		return null;
	}
}

function back(errorCode: string, next: string): never {
	const q = new URLSearchParams({ error: errorCode });
	if (next !== '/') q.set('next', next);
	throw redirect(302, `/auth?${q}`);
}

export const GET: RequestHandler = async (event) => {
	const { url, platform, cookies } = event;

	const flow = parseFlowCookie(cookies.get(OAUTH_STATE_COOKIE));
	// One use only, whatever happens next.
	cookies.delete(OAUTH_STATE_COOKIE, { path: OAUTH_COOKIE_PATH });
	const next = flow?.next ?? '/';

	// User pressed Cancel on Google's consent screen.
	const googleError = url.searchParams.get('error');
	if (googleError) back(googleError === 'access_denied' ? 'cancelled' : 'oauth', next);

	// Missing cookie usually means the 10-minute window lapsed or the flow
	// started in another browser (common with installed iOS web apps).
	if (!flow) back('expired', '/');

	const clientId = platform?.env?.GOOGLE_CLIENT_ID;
	const clientSecret = platform?.env?.GOOGLE_CLIENT_SECRET;
	if (!clientId || !clientSecret) throw error(503, 'Google sign-in is not configured.');

	// openid-client checks state, PKCE, the ID token signature, iss, aud, exp
	// and nonce. Any failure throws; log only the error class, never tokens.
	let claims: GoogleClaims;
	try {
		claims = await exchangeCode(googleConfig(clientId, clientSecret), url, flow);
	} catch (e) {
		const kind = e instanceof Error ? `${e.name}:${(e as { code?: string }).code ?? ''}` : 'unknown';
		console.error('[google-auth] code exchange rejected', kind);
		back('oauth', next);
	}

	if (!claims.email || !claims.email_verified) back('unverified', next);
	const email = claims.email.toLowerCase().trim();

	const db = getDb(platform);
	const resolved = await resolveGoogleUser(db, { ...claims, email });
	if (resolved.kind === 'conflict') back('conflict', next);
	if (resolved.kind === 'password_account') back('password_account', next);
	const { userId } = resolved;

	// Seed name and photo only where the account has none. Never overwrites a
	// name or photo the user set.
	const sets: string[] = [];
	const binds: unknown[] = [];
	const googleName = claims.name?.trim().slice(0, 80) || null;
	if (!resolved.hadName && googleName) {
		sets.push('display_name = ?');
		binds.push(googleName);
	}
	if (!resolved.hadAvatar && claims.picture) {
		const avatar = await fetchAvatarDataUrl(claims.picture);
		if (avatar) {
			sets.push('avatar = ?');
			binds.push(avatar);
		}
	}
	if (sets.length > 0) {
		binds.push(userId);
		await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
	}

	await ensureUserSetup(db, userId, email);
	await createSession(db, event, userId);

	throw redirect(302, next);
};
