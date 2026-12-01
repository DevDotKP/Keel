import { test, expect, type Page } from '@playwright/test';

// Categories: every row shows its full name, one tap opens an edit sheet with
// labelled fields and a Save button under them. The bottom nav has no Settle tab.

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

test('categories: edit and add in a sheet, no Settle tab, iPhone install steps', async ({ page, browser }) => {
	await signUp(page, `cats+${Date.now()}@example.com`, 'cats-pass-123');
	await page.getByRole('button', { name: 'Skip for now' }).click();
	await page.waitForURL((u) => u.pathname === '/');

	const nav = page.getByRole('navigation', { name: 'Main navigation' });
	await expect(nav.getByRole('link', { name: 'Settings' })).toBeVisible();
	await expect(nav.getByRole('link', { name: 'Settle' })).toHaveCount(0);

	await page.goto('/categories');
	const rows = page.getByRole('button', { name: /^Edit / });
	await expect(rows.first()).toBeVisible();
	const label = (await rows.first().getAttribute('aria-label'))!;
	const name = label.replace(/^Edit /, '');
	// The row shows the full name, never cut to "F...".
	await expect(rows.first().locator('.cat-name')).toHaveText(name);

	await rows.first().click();
	const sheet = page.getByRole('dialog', { name: 'Edit category' });
	await expect(sheet).toBeVisible();
	await sheet.getByLabel('Limit for this cycle').fill('4,500');
	await sheet.getByRole('button', { name: 'Save' }).click();
	await expect(sheet).toHaveCount(0);
	await expect(page.getByRole('button', { name: `Edit ${name}` })).toContainText('₹4,500 limit');

	const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
	expect(overflow).toBeLessThanOrEqual(0);

	// Adding: the button sits at the top, so it never needs a scroll to the foot of a long page.
	const add = page.getByRole('button', { name: '+ New spending category' });
	await expect(add).toBeVisible();
	await add.click();
	const created = page.getByRole('dialog', { name: 'New spending category' });
	await expect(created).toBeVisible();
	await created.getByLabel('Name').fill('Pets');
	await created.getByLabel('Limit for this cycle').fill('2,000');
	await created.getByRole('button', { name: 'Add category' }).click();
	await expect(created).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Edit Pets' })).toContainText('₹2,000 limit');
	expect(await page.evaluate(() => window.scrollY)).toBe(0);

	// iPhone: iOS never fires an install prompt, so Settings explains Add to Home Screen.
	const ios = await browser.newContext({
		viewport: { width: 390, height: 844 },
		storageState: await page.context().storageState(),
		userAgent:
			'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0 Mobile/15E148 Safari/604.1'
	});
	const iosPage = await ios.newPage();
	await iosPage.addInitScript(() => localStorage.setItem('keel_tour_v1', '1'));
	await iosPage.goto('/settings');
	await iosPage.getByRole('button', { name: 'Add to home screen' }).click();
	await expect(iosPage.getByText('Add to Home Screen', { exact: false }).first()).toBeVisible();
	await ios.close();
});
