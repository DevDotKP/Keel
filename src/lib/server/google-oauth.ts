// Google sign-in: OpenID Connect authorization code flow, via openid-client
// (OpenID Certified relying-party library). No hand-built crypto here.
//
// What the library enforces on the callback:
// - state matches the value bound to our httpOnly cookie (CSRF).
// - PKCE S256: the code is useless without the verifier held in that cookie.
// - ID token: signature against Google's published keys (non-repudiation
//   checks on), plus iss, aud, exp, iat and nonce.
// - redirect_uri sent to the token endpoint is the exact callback URL.
// What this module adds: same-origin `next`, and safe account linking.

import * as client from 'openid-client';

// Google's published OIDC metadata (https://accounts.google.com/.well-known/openid-configuration).
// Pinned rather than discovered on every cold start: saves a round trip, and
// these endpoints are stable public contracts.
const GOOGLE_METADATA: client.ServerMetadata = {
	issuer: 'https://accounts.google.com',
	authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
	token_endpoint: 'https://oauth2.googleapis.com/token',
	jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
	id_token_signing_alg_values_supported: ['RS256'],
	code_challenge_methods_supported: ['S256']
};

export const OAUTH_COOKIE_PATH = '/api/auth/google';

export interface OAuthFlowState {
	state: string;
	nonce: string;
	verifier: string;
	next: string;
}

export function googleConfig(
	clientId: string,
	clientSecret: string,
	fetchImpl?: typeof fetch
): client.Configuration {
	const config = new client.Configuration(
		GOOGLE_METADATA,
		clientId,
		{ client_secret: clientSecret, id_token_signed_response_alg: 'RS256' },
		client.ClientSecretPost(clientSecret)
	);
	client.enableNonRepudiationChecks(config);
	if (fetchImpl) config[client.customFetch] = fetchImpl as client.CustomFetch;
	return config;
}

// Same-origin relative paths only. Rejects "//host" and "/\host", which
// browsers treat as protocol-relative URLs (open redirect).
export function safeNext(raw: string | null | undefined): string {
	if (!raw || !raw.startsWith('/')) return '/';
	if (raw.startsWith('//') || raw.includes('\\')) return '/';
	return raw;
}

export function newFlow(next: string | null): OAuthFlowState {
	return {
		state: client.randomState(),
		nonce: client.randomNonce(),
		verifier: client.randomPKCECodeVerifier(),
		next: safeNext(next)
	};
}

export function parseFlowCookie(raw: string | undefined): OAuthFlowState | null {
	if (!raw) return null;
	try {
		const p = JSON.parse(raw) as Partial<OAuthFlowState>;
		if (!p.state || !p.nonce || !p.verifier) return null;
		return { state: p.state, nonce: p.nonce, verifier: p.verifier, next: safeNext(p.next) };
	} catch {
		return null;
	}
}

export async function buildAuthUrl(
	config: client.Configuration,
	redirectUri: string,
	flow: OAuthFlowState
): Promise<URL> {
	return client.buildAuthorizationUrl(config, {
		redirect_uri: redirectUri,
		scope: 'openid email profile',
		state: flow.state,
		nonce: flow.nonce,
		code_challenge: await client.calculatePKCECodeChallenge(flow.verifier),
		code_challenge_method: 'S256',
		access_type: 'online',
		prompt: 'select_account'
	});
}

export interface GoogleClaims {
	sub: string;
	email?: string;
	email_verified?: boolean;
	name?: string;
	picture?: string;
}

/**
 * Exchange the code and return verified ID token claims. Throws on any
 * failed check (state, PKCE, signature, iss, aud, exp, nonce).
 */
export async function exchangeCode(
	config: client.Configuration,
	callbackUrl: URL,
	flow: OAuthFlowState
): Promise<GoogleClaims> {
	const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
		pkceCodeVerifier: flow.verifier,
		expectedState: flow.state,
		expectedNonce: flow.nonce,
		idTokenExpected: true
	});
	const claims = tokens.claims();
	if (!claims?.sub) throw new Error('no_id_token_claims');
	return {
		sub: claims.sub,
		email: typeof claims.email === 'string' ? claims.email : undefined,
		email_verified: claims.email_verified === true,
		name: typeof claims.name === 'string' ? claims.name : undefined,
		picture: typeof claims.picture === 'string' ? claims.picture : undefined
	};
}

// ── Account resolution ───────────────────────────────────────────────────────

export type ResolveResult =
	| { kind: 'ok'; userId: string; created: boolean; linked: boolean; hadName: boolean; hadAvatar: boolean }
	| { kind: 'conflict' }
	| { kind: 'password_account' };

/**
 * Find or create the Keel user for a verified Google identity.
 *
 * Order: google_sub match, then email match, then new user. Google's `sub` is
 * stable per Google account across OAuth clients, so recreating the OAuth
 * client brings every existing Google user back to the same account and data.
 *
 * Email linking rules:
 * - Caller must have checked email_verified first.
 * - An account already bound to a different Google sub is never re-bound
 *   (recycled or changed email) -> conflict.
 * - A password account is never auto-linked. Password sign-up never proved
 *   inbox ownership, so the account may have been pre-registered by someone
 *   else, who could also have joined it to their own household or planted
 *   data. Linking would hand the real owner's future entries to them. The
 *   owner signs in with the password instead -> password_account.
 * - A password-less row links, but its recovery code and sessions are revoked
 *   first, so no earlier holder keeps a way in.
 */
export async function resolveGoogleUser(
	db: D1Database,
	claims: GoogleClaims & { email: string }
): Promise<ResolveResult> {
	type Row = {
		id: string;
		google_sub: string | null;
		password_hash: string | null;
		display_name: string | null;
		avatar: string | null;
	};
	const cols = 'id, google_sub, password_hash, display_name, avatar';
	const email = claims.email.toLowerCase().trim();

	const bySub = await db
		.prepare(`SELECT ${cols} FROM users WHERE google_sub = ? LIMIT 1`)
		.bind(claims.sub)
		.first<Row>();
	if (bySub) {
		return {
			kind: 'ok',
			userId: bySub.id,
			created: false,
			linked: false,
			hadName: !!bySub.display_name,
			hadAvatar: !!bySub.avatar
		};
	}

	const byEmail = await db
		.prepare(`SELECT ${cols} FROM users WHERE email = ? LIMIT 1`)
		.bind(email)
		.first<Row>();
	if (byEmail) {
		if (byEmail.google_sub && byEmail.google_sub !== claims.sub) return { kind: 'conflict' };
		if (byEmail.password_hash) return { kind: 'password_account' };
		// Password-less row (magic-link era). Google has now proven the inbox, so
		// anything a previous holder of this row left behind is revoked: the
		// recovery code (which could set a password later) and every session.
		await db.batch([
			db
				.prepare('UPDATE users SET google_sub = ?, recovery_code_hash = NULL WHERE id = ? AND google_sub IS NULL')
				.bind(claims.sub, byEmail.id),
			db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(byEmail.id)
		]);
		return {
			kind: 'ok',
			userId: byEmail.id,
			created: false,
			linked: true,
			hadName: !!byEmail.display_name,
			hadAvatar: !!byEmail.avatar
		};
	}

	// New user. INSERT OR IGNORE + re-select absorbs a double-click race on the
	// unique email/google_sub indexes without creating a duplicate.
	await db
		.prepare('INSERT OR IGNORE INTO users (email, google_sub) VALUES (?, ?)')
		.bind(email, claims.sub)
		.run();
	const created = await db
		.prepare('SELECT id, google_sub FROM users WHERE email = ? LIMIT 1')
		.bind(email)
		.first<{ id: string; google_sub: string | null }>();
	if (!created || created.google_sub !== claims.sub) return { kind: 'conflict' };
	return { kind: 'ok', userId: created.id, created: true, linked: false, hadName: false, hadAvatar: false };
}
