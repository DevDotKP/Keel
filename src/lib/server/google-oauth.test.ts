import { describe, it, expect, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import * as oidc from 'openid-client';
import {
	buildAuthUrl,
	exchangeCode,
	googleConfig,
	newFlow,
	parseFlowCookie,
	resolveGoogleUser,
	safeNext,
	type GoogleClaims,
	type OAuthFlowState
} from './google-oauth';

// ── Minimal D1 shim over node:sqlite with the real migrations applied ──────────

function makeDb(): { d1: D1Database; raw: DatabaseSync } {
	const raw = new DatabaseSync(':memory:');
	for (const f of readdirSync('migrations').sort()) raw.exec(readFileSync(`migrations/${f}`, 'utf8'));
	const prep = (sql: string) => {
		let args: unknown[] = [];
		const stmt = {
			bind(...a: unknown[]) {
				args = a;
				return stmt;
			},
			async first<T>() {
				return (raw.prepare(sql).get(...(args as never[])) ?? null) as T | null;
			},
			async run() {
				raw.prepare(sql).run(...(args as never[]));
				return { success: true };
			},
			async all<T>() {
				return { results: raw.prepare(sql).all(...(args as never[])) as T[] };
			},
			_exec() {
				raw.prepare(sql).run(...(args as never[]));
			}
		};
		return stmt;
	};
	const d1 = {
		prepare: prep,
		async batch(stmts: { _exec(): void }[]) {
			raw.exec('BEGIN');
			try {
				for (const s of stmts) s._exec();
				raw.exec('COMMIT');
			} catch (e) {
				raw.exec('ROLLBACK');
				throw e;
			}
			return [];
		}
	} as unknown as D1Database;
	return { d1, raw };
}

// ── Fake Google: token endpoint + JWKS behind openid-client's fetch hook ──────

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const CALLBACK = 'https://keel.test/api/auth/google/callback';

type Keys = Awaited<ReturnType<typeof generateKeyPair>>;
let googleKeys: Keys;
let jwk: JWK;

beforeEach(async () => {
	googleKeys = await generateKeyPair('RS256', { extractable: true });
	jwk = { ...(await exportJWK(googleKeys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
});

async function idToken(over: Record<string, unknown> = {}, key = googleKeys.privateKey, kid = 'k1') {
	const now = Math.floor(Date.now() / 1000);
	const claims: Record<string, unknown> = {
		iss: 'https://accounts.google.com',
		aud: CLIENT_ID,
		sub: 'g-123',
		email: 'asha@example.com',
		email_verified: true,
		iat: now,
		exp: now + 300,
		...over
	};
	for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
	return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid }).sign(key);
}

function fakeGoogle(token: string, seen: { body?: URLSearchParams } = {}) {
	return (async (url: string, init?: RequestInit) => {
		if (url === 'https://oauth2.googleapis.com/token') {
			seen.body = new URLSearchParams(String(init?.body));
			return Response.json({ access_token: 'at', token_type: 'Bearer', expires_in: 3599, id_token: token });
		}
		if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
		return new Response('not found', { status: 404 });
	}) as unknown as typeof fetch;
}

async function run(flow: OAuthFlowState, token: string, state = flow.state, seen = {}) {
	const cfg = googleConfig(CLIENT_ID, 'secret', fakeGoogle(token, seen));
	return exchangeCode(cfg, new URL(`${CALLBACK}?code=abc&state=${state}`), flow);
}

describe('safeNext', () => {
	it.each([
		['/insights', '/insights'],
		['/a?b=1', '/a?b=1'],
		[null, '/'],
		['https://evil.com', '/'],
		['//evil.com', '/'],
		['/\\evil.com', '/'],
		['/%5Cevil', '/%5Cevil']
	])('%s -> %s', (input, out) => expect(safeNext(input)).toBe(out));
});

describe('authorization request', () => {
	it('carries state, nonce and an S256 challenge, never the verifier', async () => {
		const flow = newFlow('/x');
		const u = await buildAuthUrl(googleConfig(CLIENT_ID, 's'), CALLBACK, flow);
		expect(u.origin + u.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
		expect(u.searchParams.get('state')).toBe(flow.state);
		expect(u.searchParams.get('nonce')).toBe(flow.nonce);
		expect(u.searchParams.get('redirect_uri')).toBe(CALLBACK);
		expect(u.searchParams.get('code_challenge_method')).toBe('S256');
		expect(u.searchParams.get('code_challenge')).toBe(await oidc.calculatePKCECodeChallenge(flow.verifier));
		expect(u.href).not.toContain(flow.verifier);
	});

	it('rejects malformed or partial cookies and re-sanitises next', () => {
		expect(parseFlowCookie(undefined)).toBeNull();
		expect(parseFlowCookie('not json')).toBeNull();
		expect(parseFlowCookie(JSON.stringify({ state: 's' }))).toBeNull();
		expect(parseFlowCookie(JSON.stringify({ state: 's', nonce: 'n', verifier: 'v', next: '//evil' }))?.next).toBe('/');
	});
});

describe('exchangeCode (library-verified)', () => {
	it('valid flow returns verified claims and sends the PKCE verifier and exact redirect_uri', async () => {
		const flow = newFlow('/');
		const seen: { body?: URLSearchParams } = {};
		const c = await run(flow, await idToken({ nonce: flow.nonce }), flow.state, seen);
		expect(c).toMatchObject({ sub: 'g-123', email: 'asha@example.com', email_verified: true });
		expect(seen.body?.get('code_verifier')).toBe(flow.verifier);
		expect(seen.body?.get('redirect_uri')).toBe(CALLBACK);
	});

	it('rejects a state mismatch before calling Google', async () => {
		const flow = newFlow('/');
		const seen: { body?: URLSearchParams } = {};
		await expect(run(flow, await idToken({ nonce: flow.nonce }), 'forged', seen)).rejects.toThrow();
		expect(seen.body).toBeUndefined();
	});

	it.each([
		['wrong audience', { aud: 'someone-else' }, 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'],
		['wrong issuer', { iss: 'https://evil.example' }, 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'],
		['expired', { exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 }, 'OAUTH_JWT_TIMESTAMP_CHECK_FAILED'],
		['missing nonce', { nonce: undefined }, 'OAUTH_INVALID_RESPONSE'],
		['nonce from another flow', { nonce: 'other' }, 'OAUTH_JWT_CLAIM_COMPARISON_FAILED']
	])('rejects %s', async (_l, over, code) => {
		const flow = newFlow('/');
		await expect(run(flow, await idToken({ nonce: flow.nonce, ...over }))).rejects.toMatchObject({ code });
	});

	it('rejects a token signed by a key Google did not publish', async () => {
		const flow = newFlow('/');
		const other = await generateKeyPair('RS256');
		await expect(run(flow, await idToken({ nonce: flow.nonce }, other.privateKey))).rejects.toMatchObject({
			cause: { message: 'JWT signature verification failed' }
		});
	});

	it('rejects a tampered payload', async () => {
		const flow = newFlow('/');
		const [h, , sig] = (await idToken({ nonce: flow.nonce })).split('.');
		const forged = (await idToken({ nonce: flow.nonce, sub: 'attacker' })).split('.')[1];
		await expect(run(flow, `${h}.${forged}.${sig}`)).rejects.toMatchObject({
			cause: { message: 'JWT signature verification failed' }
		});
	});

	it('reports email_verified false when Google says so', async () => {
		const flow = newFlow('/');
		const c = await run(flow, await idToken({ nonce: flow.nonce, email_verified: false }));
		expect(c.email_verified).toBe(false);
	});
});

describe('resolveGoogleUser', () => {
	const claims = (over: Partial<GoogleClaims> = {}) =>
		({ sub: 'g-123', email: 'asha@example.com', email_verified: true, ...over }) as GoogleClaims & { email: string };

	it('new user: creates exactly one account', async () => {
		const { d1, raw } = makeDb();
		const r = await resolveGoogleUser(d1, claims());
		expect(r).toMatchObject({ kind: 'ok', created: true });
		expect(raw.prepare('SELECT COUNT(1) n FROM users').get()).toEqual({ n: 1 });
	});

	it('returning Google user (OAuth client recreated): same account, no duplicate', async () => {
		const { d1, raw } = makeDb();
		raw.prepare("INSERT INTO users (id, email, google_sub, display_name) VALUES ('u1', 'asha@example.com', 'g-123', 'Asha')").run();
		const r = await resolveGoogleUser(d1, claims());
		expect(r).toMatchObject({ kind: 'ok', userId: 'u1', created: false, linked: false, hadName: true });
		expect(raw.prepare('SELECT COUNT(1) n FROM users').get()).toEqual({ n: 1 });
	});

	it('returning user whose Google email changed: still matched by sub', async () => {
		const { d1 } = makeDb();
		const r0 = await resolveGoogleUser(d1, claims());
		const r1 = await resolveGoogleUser(d1, claims({ email: 'asha.new@example.com' }));
		expect(r1.kind === 'ok' && r0.kind === 'ok' && r1.userId === r0.userId).toBe(true);
	});

	it('email match is case-insensitive', async () => {
		const { d1, raw } = makeDb();
		raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'asha@example.com')").run();
		const r = await resolveGoogleUser(d1, claims({ email: 'Asha@Example.com' }));
		expect(r).toMatchObject({ kind: 'ok', userId: 'u1', linked: true });
	});

	it('old password-less account: links, revokes its recovery code and every session (AUTH-01)', async () => {
		const { d1, raw } = makeDb();
		raw.prepare("INSERT INTO users (id, email, recovery_code_hash) VALUES ('u1', 'asha@example.com', 'planted')").run();
		raw.prepare("INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ('u1', 'h', '2099-01-01')").run();
		const r = await resolveGoogleUser(d1, claims());
		expect(r).toMatchObject({ kind: 'ok', userId: 'u1', linked: true });
		expect(raw.prepare("SELECT google_sub, recovery_code_hash FROM users WHERE id='u1'").get()).toEqual({
			google_sub: 'g-123',
			recovery_code_hash: null
		});
		expect(raw.prepare('SELECT COUNT(1) n FROM sessions').get()).toEqual({ n: 0 });
	});

	it('password account is never auto-linked: nothing changes, owner keeps password and sessions', async () => {
		const { d1, raw } = makeDb();
		raw.prepare("INSERT INTO users (id, email, password_hash, recovery_code_hash) VALUES ('u1', 'asha@example.com', 'ph', 'rh')").run();
		raw.prepare("INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ('u1', 'h', '2099-01-01')").run();
		expect(await resolveGoogleUser(d1, claims())).toEqual({ kind: 'password_account' });
		expect(raw.prepare("SELECT google_sub, password_hash, recovery_code_hash FROM users WHERE id='u1'").get()).toEqual({
			google_sub: null,
			password_hash: 'ph',
			recovery_code_hash: 'rh'
		});
		expect(raw.prepare('SELECT COUNT(1) n FROM sessions').get()).toEqual({ n: 1 });
		expect(raw.prepare('SELECT COUNT(1) n FROM users').get()).toEqual({ n: 1 });
	});

	it('pre-registered password account in an attacker household: Google sign-in cannot enter it (SEC-B1)', async () => {
		const { d1, raw } = makeDb();
		raw.prepare("INSERT INTO users (id, email) VALUES ('att', 'attacker@example.com')").run();
		raw.prepare("INSERT INTO users (id, email, password_hash) VALUES ('pre', 'asha@example.com', 'ph')").run();
		raw.prepare("INSERT INTO households (id, name, created_by) VALUES ('h-att', 'Shared', 'att')").run();
		raw.prepare("INSERT INTO household_members (household_id, user_id) VALUES ('h-att', 'pre')").run();
		expect(await resolveGoogleUser(d1, claims())).toEqual({ kind: 'password_account' });
		expect(raw.prepare("SELECT google_sub FROM users WHERE id='pre'").get()).toEqual({ google_sub: null });
	});

	it('email already bound to a different Google account: refuses, changes nothing', async () => {
		const { d1, raw } = makeDb();
		raw.prepare("INSERT INTO users (id, email, google_sub) VALUES ('u1', 'asha@example.com', 'g-OTHER')").run();
		expect(await resolveGoogleUser(d1, claims())).toEqual({ kind: 'conflict' });
		expect(raw.prepare("SELECT google_sub FROM users WHERE id='u1'").get()).toEqual({ google_sub: 'g-OTHER' });
	});

	it('deleted account is not resurrected', async () => {
		const { d1, raw } = makeDb();
		raw.prepare("INSERT INTO users (id, email) VALUES ('u1', 'deleted+u1@keel.deleted')").run();
		const r = await resolveGoogleUser(d1, claims());
		expect(r.kind === 'ok' && r.userId !== 'u1' && r.created).toBe(true);
	});

	it('double-submitted callback for a new user: one account', async () => {
		const { d1, raw } = makeDb();
		const [a, b] = await Promise.all([resolveGoogleUser(d1, claims()), resolveGoogleUser(d1, claims())]);
		expect(a.kind === 'ok' && b.kind === 'ok' && a.userId === b.userId).toBe(true);
		expect(raw.prepare('SELECT COUNT(1) n FROM users').get()).toEqual({ n: 1 });
	});
});
