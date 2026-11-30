import { test, expect, type Page } from '@playwright/test';

// Settle up must store exactly what the user types (MONEY-04) and must accept
// an overdrawn balance and a repeat settle without a 500 (DATA-11, UX-02).

test.use({ viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ page }) => {
	await page.addInitScript(() => localStorage.setItem('keel_tour_v1', '1'));
});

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

async function settleAmount(page: Page, amount: string, belowZero: boolean) {
	await page.getByRole('button', { name: /^(Settle up|Settled up)/ }).click();
	const sheet = page.getByRole('dialog', { name: 'Settle up' });
	await expect(sheet).toBeVisible();
	await sheet.getByLabel("What's in your bank right now?").fill(amount);
	if (belowZero) await sheet.getByLabel('My bank balance is below zero').check();
	const [res] = await Promise.all([
		page.waitForResponse(
			(r) => /\/api\/periods\/[^/]+\/harbour$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST'
		),
		sheet.getByRole('button', { name: /^Settle( again)?$/ }).click()
	]);
	expect(res.status()).toBe(200);
	await expect(sheet).toBeHidden();
}

async function balancePaise(page: Page): Promise<number> {
	const res = await page.request.get('/api/account');
	expect(res.status()).toBe(200);
	return (await res.json()).balance_paise;
}

test('settle stores what was typed, then a below-zero correction, with no 500', async ({ page }) => {
	await signUp(page, `settle+${Date.now()}@example.com`, 'settle-pass-123');

	// Skip onboarding, then add one entry: the Settle card shows once there is history.
	await page.getByRole('button', { name: 'Skip for now' }).click();
	await page.waitForURL((u) => u.pathname === '/');
	const add = await page.request.post('/api/transactions', {
		data: { amount_paise: 12345, description: 'e2e chai', occurred_at: new Date().toISOString() }
	});
	expect(add.status()).toBe(201);
	await page.reload();

	// MONEY-04: "47210.05" settles at 4721005 paise.
	await settleAmount(page, '47210.05', false);
	expect(await balancePaise(page)).toBe(4721005);

	// DATA-11 + UX-03: settle the same cycle again, below zero, minus 5,000.
	await page.reload();
	await settleAmount(page, '5,000', true);
	expect(await balancePaise(page)).toBe(-500000);
});
