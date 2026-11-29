import type { RequestEvent } from '@sveltejs/kit';
import { dev } from '$app/environment';
import type { User } from '$lib/types';

export const SESSION_COOKIE = 'keel_session';
export const OAUTH_STATE_COOKIE = 'keel_oauth_state';
export const COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days in seconds

// SHA-256 of a raw string; returns lowercase hex.
export async function sha256(input: string): Promise<string> {
	const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
	return Array.from(new Uint8Array(buf))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

// 256 bits of CSPRNG entropy encoded as lowercase hex (64 chars).
function randomToken(): string {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
}

// Produce a UTC datetime string SQLite can compare with datetime('now').
function sqliteUtc(date: Date): string {
	return date.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Create a session for the given user_id and set the session cookie.
 * Called by password sign-in, sign-up and the Google OAuth callback.
 */
export async function createSession(
	db: D1Database,
	event: RequestEvent,
	userId: string
): Promise<void> {
	const sessionToken = randomToken();
	const sessionHash = await sha256(sessionToken);
	const expiresAt = sqliteUtc(new Date(Date.now() + COOKIE_MAX_AGE * 1000));

	await db
		.prepare('INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)')
		.bind(userId, sessionHash, expiresAt)
		.run();

	event.cookies.set(SESSION_COOKIE, sessionToken, {
		path: '/',
		httpOnly: true,
		secure: !dev,
		sameSite: 'lax',
		maxAge: COOKIE_MAX_AGE
	});
}

/**
 * Resolve the session cookie to a user_id.
 * Returns null if no valid session exists.
 */
export async function getSessionUser(
	db: D1Database,
	event: RequestEvent
): Promise<string | null> {
	const cookie = event.cookies.get(SESSION_COOKIE);
	if (!cookie) return null;

	const hash = await sha256(cookie);
	const session = await db
		.prepare(
			"SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > datetime('now') LIMIT 1"
		)
		.bind(hash)
		.first<{ user_id: string }>();

	return session?.user_id ?? null;
}

/**
 * Clear the session cookie and delete the session row.
 */
export async function clearSession(db: D1Database, event: RequestEvent): Promise<void> {
	const cookie = event.cookies.get(SESSION_COOKIE);
	if (cookie) {
		const hash = await sha256(cookie);
		await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(hash).run();
	}
	event.cookies.delete(SESSION_COOKIE, { path: '/' });
}
