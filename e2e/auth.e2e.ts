import { test, expect, type Page } from '@playwright/test';

// Login must never break silently again. These run on the built app in
// `wrangler pages dev` with a fresh local D1 and dummy Google credentials, so
// they cover everything Keel controls. A real Google round trip (consent
// screen, a deleted or misconfigured OAuth client) is covered by the
// production auth canary workflow instead.

test.beforeEach(async ({ page }) => {
	await page.addInitScript(() => localStorage.setItem('keel_tour_v1', '1'));
});

const hasSession = async (page: Page) =>
	(await page.context().cookies()).some((c) => c.name === 'keel_session');

async function signUp(page: Page, email: string, password: string) {
	await page.goto('/auth');
	await page.getByRole('button', { name: 'Create an account' }).click();
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Create account' }).click();
	await expect(page.getByText('Save your recovery code')).toBeVisible();
	await page.getByRole('button', { name: 'I saved it, continue' }).click();
	await page.waitForURL(/\/(welcome)?(\?.*)?$/, { timeout: 10_000 });
}

test('password: sign up, sign out, sign back in', async ({ page }) => {
	const email = `e2e+${Date.now()}@example.com`;
	const password = 'e2e-pass-12345';

	await signUp(page, email, password);
	expect(await hasSession(page)).toBe(true);

	// Sign out ends the session server-side and clears the cookie.
	await page.request.post('/api/auth/signout', { maxRedirects: 0 });
	expect(await hasSession(page)).toBe(false);
	await page.goto('/');
	await expect(page).toHaveURL(/\/auth/);

	// Returning user signs back in with the same password.
	await page.getByLabel('Email').fill(email);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: 10_000 });
	expect(await hasSession(page)).toBe(true);
});

test('wrong password shows one generic error and no session', async ({ page }) => {
	await page.goto('/auth');
	await page.getByLabel('Email').fill(`nobody+${Date.now()}@example.com`);
	await page.getByLabel('Password').fill('not-the-password');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await expect(page.getByRole('alert')).toHaveText('Wrong email or password.');
	expect(await hasSession(page)).toBe(false);
});

test('an unknown or expired session cookie is treated as signed out', async ({ page, baseURL }) => {
	await page.context().addCookies([{ name: 'keel_session', value: 'expired-or-forged', url: baseURL! }]);
	await page.goto('/');
	await expect(page).toHaveURL(/\/auth/);
});

test('Google start: PKCE, state and nonce; flow cookie is httpOnly and scoped', async ({ page }) => {
	const res = await page.request.get('/api/auth/google?next=/insights', { maxRedirects: 0 });
	expect(res.status()).toBe(302);
	const loc = new URL(res.headers()['location']);
	expect(loc.origin + loc.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
	for (const p of ['state', 'nonce', 'code_challenge']) expect(loc.searchParams.get(p)).toBeTruthy();
	expect(loc.searchParams.get('code_challenge_method')).toBe('S256');
	expect(loc.searchParams.get('redirect_uri')).toMatch(/\/api\/auth\/google\/callback$/);

	const flow = (await page.context().cookies()).find((c) => c.name === 'keel_oauth_state');
	expect(flow?.httpOnly).toBe(true);
	expect(flow?.sameSite).toBe('Lax');
	expect(flow?.path).toBe('/api/auth/google');
	expect(flow?.value).not.toContain(loc.searchParams.get('code_challenge')!);
});

test('cancelled Google consent returns to sign-in with a clear message', async ({ page }) => {
	await page.request.get('/api/auth/google?next=/insights', { maxRedirects: 0 });
	await page.goto('/api/auth/google/callback?error=access_denied');
	await expect(page).toHaveURL(/\/auth\?error=cancelled/);
	await expect(page.getByRole('alert')).toContainText('cancelled');
	expect(await hasSession(page)).toBe(false);
});

test('a forged state is rejected without a session', async ({ page }) => {
	await page.request.get('/api/auth/google', { maxRedirects: 0 });
	await page.goto('/api/auth/google/callback?code=x&state=forged');
	await expect(page.getByRole('alert')).toContainText('Google sign-in failed');
	expect(await hasSession(page)).toBe(false);
});

test('a callback with no flow cookie says the flow expired', async ({ page }) => {
	await page.goto('/api/auth/google/callback?code=x&state=y');
	await expect(page.getByRole('alert')).toContainText('took too long');
});

test('next cannot redirect off-site', async ({ page }) => {
	await page.goto('/auth?next=/%5Cevil.com');
	const href = await page.getByRole('button', { name: /Continue with Google/i }).getAttribute('href');
	expect(href).not.toContain('evil');
});
