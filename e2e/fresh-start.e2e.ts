import { test, expect, type Page } from '@playwright/test';

// Fresh Start end to end at phone size (routing/tasks/F1-design.md, section 10):
// reset, opening balance, archive, export, undo, reset again, permanent delete.
// The preview server runs with FRESH_START_ENABLED=true (playwright.config.ts).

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

async function noHorizontalScroll(page: Page) {
	const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
	expect(overflow).toBeLessThanOrEqual(0);
}

/** Whether the ledger holds an entry with this description. Read from the API: on the first day of a cycle, entries from two days ago sit in a collapsed older cycle. */
async function hasEntry(page: Page, description: string): Promise<boolean> {
	const list = (await (await page.request.get('/api/transactions?limit=200')).json()) as Array<{ description: string | null }>;
	return list.some((t) => t.description === description);
}

async function startFresh(page: Page, balance: string | null) {
	await page.goto('/settings');
	await page.getByRole('link', { name: /Fresh start/ }).click();
	await expect(page.getByRole('heading', { name: 'Start a fresh cycle' })).toBeVisible();
	await noHorizontalScroll(page);
	await page.getByRole('radio', { name: /^Today,/ }).check();
	await page.getByRole('button', { name: 'Continue' }).click();
	await expect(page.getByText('You can undo this until')).toBeVisible();
	await noHorizontalScroll(page);
	await page.getByRole('button', { name: 'Start fresh' }).click();
	await expect(page.getByText('Your recurring items are ready.')).toBeVisible();
	if (balance !== null) {
		await page.getByLabel("What's in your account now?").fill(balance);
		await page.getByRole('button', { name: 'Save' }).click();
	} else {
		await page.getByRole('button', { name: 'Skip for now' }).click();
	}
	await page.waitForURL((u) => u.pathname === '/');
}

test('fresh start: reset, balance, archive, export, undo, reset again, delete', async ({ page }) => {
	await signUp(page, `fresh+${Date.now()}@example.com`, 'fresh-pass-123');
	await page.getByRole('button', { name: 'Skip for now' }).click();
	await page.waitForURL((u) => u.pathname === '/');

	// Three entries from two days ago (a fresh start from today archives them) and a
	// monthly recurring expense that is not due yet.
	const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
	for (const [i, paise] of [123400, 56700, 8900].entries()) {
		const res = await page.request.post('/api/transactions', {
			data: { amount_paise: paise, description: `e2e old ${i + 1}`, occurred_at: twoDaysAgo }
		});
		expect(res.status()).toBe(201);
	}
	const cats = (await (await page.request.get('/api/categories')).json()) as Array<{ id: string; name: string }>;
	const nextMonth = new Date();
	nextMonth.setMonth(nextMonth.getMonth() + 1);
	const rec = await page.request.post('/api/recurring-expenses', {
		data: {
			name: 'e2e rent',
			amount_paise: 50000,
			category_id: cats.find((c) => c.name === 'Uncategorized')!.id,
			frequency: 'monthly',
			start_date: nextMonth.toISOString().slice(0, 10)
		}
	});
	expect(rec.ok()).toBe(true);
	await page.reload();
	expect(await hasEntry(page, 'e2e old 1')).toBe(true);

	// The dashboard carries a Start fresh button of its own.
	await expect(page.getByTestId('dashboard-fresh-start')).toBeVisible();

	// Reset with an opening balance.
	await startFresh(page, '25,000');
	await expect(page.getByText(/^Fresh start from .*\. Undo until .*\.$/)).toBeVisible();
	expect(await hasEntry(page, 'e2e old 1')).toBe(false);
	const acct = await (await page.request.get('/api/account')).json();
	expect(acct.balance_paise).toBe(2500000);
	await noHorizontalScroll(page);

	// Insights shows none of the old spend.
	await page.goto('/insights');
	await expect(page.locator('body')).not.toContainText('1,234');

	// Past cycles lists the archive, and the export carries the three entries.
	await page.goto('/settings');
	await page.getByRole('link', { name: /Past cycles/ }).click();
	const archive = page.getByRole('link', { name: /3 entries/ });
	await expect(archive).toBeVisible();
	await archive.click();
	await page.waitForURL(/\/settings\/past-cycles\/[^/]+$/);
	await noHorizontalScroll(page);
	const id = page.url().split('/').pop()!;
	const csv = await page.request.get(`/api/fresh-start/${id}/export?format=csv`);
	expect(csv.status()).toBe(200);
	const body = await csv.text();
	for (const n of [1, 2, 3]) expect(body).toContain(`e2e old ${n}`);
	await expect(page.getByRole('button', { name: 'Delete permanently' })).toBeVisible();

	// Undo brings the entries back.
	await page.getByRole('button', { name: 'Undo fresh start' }).click();
	await page.waitForURL((u) => u.pathname === '/');
	expect(await hasEntry(page, 'e2e old 1')).toBe(true);

	// Fresh start again, skip the balance, then delete the archive for good.
	await startFresh(page, null);
	expect(await hasEntry(page, 'e2e old 1')).toBe(false);
	await page.goto('/settings/past-cycles');
	await page.getByRole('link', { name: /3 entries/ }).click();
	await page.getByRole('button', { name: 'Delete permanently' }).click();
	const dialog = page.getByRole('alertdialog');
	await expect(dialog).toContainText('This cannot be undone.');
	await dialog.getByRole('button', { name: 'Delete for good' }).click();
	await page.waitForURL((u) => u.pathname === '/settings/past-cycles');
	await expect(page.getByTestId('past-empty')).toBeVisible();
});

test('fresh start offline: the button is disabled, and a queued entry reaches the server before the reset', async ({ page, context }) => {
	await signUp(page, `freshoff+${Date.now()}@example.com`, 'fresh-pass-123');
	await page.getByRole('button', { name: 'Skip for now' }).click();
	await page.waitForURL((u) => u.pathname === '/');

	await page.goto('/settings/fresh-start');
	await page.getByRole('radio', { name: /^Today,/ }).check();
	await page.getByRole('button', { name: 'Continue' }).click();
	const confirm = page.getByRole('button', { name: 'Start fresh' });
	await expect(confirm).toBeEnabled();

	await context.setOffline(true);
	await expect(confirm).toBeDisabled();
	await expect(page.getByText('Fresh start needs a connection.')).toBeVisible();

	// An entry typed while offline waits in the same IndexedDB queue the add sheet uses.
	await page.evaluate(
		() =>
			new Promise<void>((resolve, reject) => {
				const req = indexedDB.open('keel-offline', 1);
				req.onupgradeneeded = () => req.result.createObjectStore('pending-transactions', { keyPath: 'id' });
				req.onerror = () => reject(req.error);
				req.onsuccess = () => {
					const db = req.result;
					const tx = db.transaction('pending-transactions', 'readwrite');
					tx.objectStore('pending-transactions').put({
						id: crypto.randomUUID(),
						payload: { amount_paise: 4200, description: 'e2e queued offline', occurred_at: new Date().toISOString() },
						queued_at: new Date().toISOString()
					});
					tx.oncomplete = () => {
						db.close();
						resolve();
					};
					tx.onerror = () => reject(tx.error);
				};
			})
	);

	const order: string[] = [];
	page.on('request', (r) => {
		if (r.method() !== 'POST') return;
		const path = new URL(r.url()).pathname;
		if (path === '/api/transactions' || path === '/api/fresh-start') order.push(path);
	});
	await context.setOffline(false);
	await expect(confirm).toBeEnabled();
	await confirm.click();
	await expect(page.getByText('Your recurring items are ready.')).toBeVisible();

	expect(order.indexOf('/api/transactions')).toBeGreaterThanOrEqual(0);
	expect(order.indexOf('/api/transactions')).toBeLessThan(order.indexOf('/api/fresh-start'));
	// Dated today, the entry is in the new cycle, not in the archive.
	const list = (await (await page.request.get('/api/transactions')).json()) as Array<{ description: string }> | { transactions: Array<{ description: string }> };
	const rows = Array.isArray(list) ? list : list.transactions;
	expect(rows.map((r) => r.description)).toContain('e2e queued offline');
});

test.describe('small phone 360x640', () => {
	test.use({ viewport: { width: 360, height: 640 } });

	test('fresh start screens do not scroll sideways, confirm stays reachable', async ({ page }) => {
		await signUp(page, `fresh360+${Date.now()}@example.com`, 'fresh-pass-123');
		await page.getByRole('button', { name: 'Skip for now' }).click();
		await page.waitForURL((u) => u.pathname === '/');
		await page.goto('/settings/fresh-start');
		await noHorizontalScroll(page);
		await page.getByRole('button', { name: 'Continue' }).click();
		const confirm = page.getByRole('button', { name: 'Start fresh' });
		await expect(confirm).toBeInViewport();
		await noHorizontalScroll(page);
		const box = await confirm.boundingBox();
		expect(box!.height).toBeGreaterThanOrEqual(44);
		await confirm.click();
		await expect(page.getByLabel("What's in your account now?")).toBeVisible();
		await noHorizontalScroll(page);
		await page.goto('/settings/past-cycles');
		await noHorizontalScroll(page);
	});
});
