import { defineConfig } from '@playwright/test';

export default defineConfig({
	webServer: {
		// The preview server (wrangler pages dev) uses a local D1 that starts
		// empty — apply migrations first or every request 500s on missing tables.
		// Dummy Google credentials let the OAuth start and callback error paths
		// run without a real client; nothing ever reaches Google.
		command:
			'npm run build && npx wrangler d1 migrations apply keel-prod --local && npm run preview -- --binding GOOGLE_CLIENT_ID=e2e-client --binding GOOGLE_CLIENT_SECRET=e2e-secret --binding FRESH_START_ENABLED=true',
		port: 4173,
		timeout: 180_000
	},
	use: { baseURL: 'http://localhost:4173' },
	testMatch: '**/*.e2e.{ts,js}'
});
