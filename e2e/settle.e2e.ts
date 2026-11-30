import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';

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
	await page.getByRole('button', { name: /^(Next settle|Settle up|Settled up)/ }).click();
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

// UX-13, UI-03, UX-02 at the smallest supported phone.
test.describe('small phone', () => {
	test.use({ viewport: { width: 360, height: 640 } });

	async function startAccount(page: Page, tag: string) {
		await signUp(page, `${tag}+${Date.now()}@example.com`, 'settle-pass-123');
		await page.getByRole('button', { name: 'Skip for now' }).click();
		await page.waitForURL((u) => u.pathname === '/');
	}

	test('UX-13 CTA visible with 50 entries', async ({ page }) => {
		await startAccount(page, 'ux13');
		for (let i = 0; i < 50; i++) {
			const res = await page.request.post('/api/transactions', {
				data: { amount_paise: 1000 + i, description: `e2e entry ${i}`, occurred_at: new Date().toISOString() }
			});
			expect(res.status()).toBe(201);
		}
		await page.goto('/harbour');
		const button = page.getByRole('button', { name: /^Settle( up)?$/ });
		await expect(button).toBeVisible();
		const box = await button.boundingBox();
		const navTop = (await page.locator('nav.app-nav').boundingBox())!.y;
		expect(box!.y).toBeGreaterThanOrEqual(0);
		expect(box!.y + box!.height).toBeLessThanOrEqual(navTop);
	});

	test('UI-03 no focused element under the nav', async ({ page }) => {
		await startAccount(page, 'ui03');
		await page.request.post('/api/transactions', {
			data: { amount_paise: 5000, description: 'e2e focus', occurred_at: new Date().toISOString() }
		});
		for (const path of ['/', '/harbour']) {
			await page.goto(path);
			const navTop = (await page.locator('nav.app-nav').boundingBox())!.y;
			for (let i = 0; i < 40; i++) {
				await page.keyboard.press('Tab');
				const rect = await page.evaluate(() => {
					const el = document.activeElement;
					if (!el || el === document.body || el.closest('nav.app-nav')) return null;
					const r = el.getBoundingClientRect();
					return { top: r.top, bottom: r.bottom };
				});
				if (rect) expect(rect.top).toBeLessThan(navTop);
			}
		}
	});

	test('UX-02 one tap closes old cycles', async ({ page }) => {
		await startAccount(page, 'ux02');
		await page.request.post('/api/transactions', {
			data: { amount_paise: 5000, description: 'e2e old', occurred_at: new Date().toISOString() }
		});
		const acc = await (await page.request.get('/api/account')).json();
		// Two older open cycles, written straight to the local D1 the preview server uses.
		const sql = [
			['2026-01-01', '2026-01-31'],
			['2026-02-01', '2026-02-28']
		]
			.map(
				([a, b]) =>
					`INSERT INTO reconciliation_periods (account_id, period_start, period_end, cadence, opening_balance_paise) VALUES ('${acc.current_period.account_id}', '${a}', '${b}', 'monthly', 0)`
			)
			.join('; ');
		execFileSync('npx', ['wrangler', 'd1', 'execute', 'keel-prod', '--local', '--command', sql], { stdio: 'pipe' });
		await page.reload();
		await expect(page.getByText(/cycles? still open/)).toBeVisible();
		const [res] = await Promise.all([
			page.waitForResponse((r) => new URL(r.url()).pathname === '/api/periods/amnesty'),
			page.getByRole('button', { name: 'Close old cycles' }).click()
		]);
		expect(res.status()).toBe(200);
		await expect(page.getByText(/cycles? still open/)).toBeHidden();
	});
});
