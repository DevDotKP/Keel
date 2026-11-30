<script lang="ts">
	import { onMount } from 'svelte';
	import { ChevronLeft } from 'lucide-svelte';
	import { goto } from '$app/navigation';
	import Spinner from '$lib/components/Spinner.svelte';
	import MoneyField from '$lib/components/MoneyField.svelte';
	import { getPendingCount, flushQueue } from '$lib/utils/offline-queue';
	import { formatPaise } from '$lib/utils/money';
	import { formatShortDay } from '$lib/time/ist';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type Choice = 'today' | 'cycle' | 'pick';
	let step = $state<1 | 2 | 3>(1);
	let choice = $state<Choice>('today');
	// svelte-ignore state_referenced_locally
	let picked = $state(data.today);
	let loadingPreview = $state(false);
	let submitting = $state(false);
	let saving = $state(false);
	let error = $state<string | null>(null);
	let savingFirst = $state<number | null>(null);
	let online = $state(true);

	// One id per attempt: a retry after a dropped connection reuses it, so the server replays, not repeats.
	let requestId = $state(crypto.randomUUID());
	let requestDate = $state('');

	let result = $state<{ id: string; start_date: string; moved_count: number; needs_opening_balance: boolean } | null>(null);
	let balancePaise = $state<number | null>(null);
	let balanceRaw = $state('');
	let belowZero = $state(false);

	let startDate = $derived(choice === 'today' ? data.today : choice === 'cycle' ? data.cycleStart : picked);
	let dateOk = $derived(/^\d{4}-\d{2}-\d{2}$/.test(startDate) && startDate <= data.today && startDate >= data.cycleStart);

	onMount(() => {
		online = navigator.onLine;
	});

	function plural(n: number, one: string, many: string): string {
		return `${n} ${n === 1 ? one : many}`;
	}

	async function toConfirm() {
		if (!dateOk) {
			error = `Pick a date from ${data.cycleStartLabel} to ${data.todayLabel}.`;
			return;
		}
		error = null;
		loadingPreview = true;
		// The counts come from the server load for this date.
		await goto(`?start=${startDate}`, { replaceState: true, noScroll: true, keepFocus: true });
		loadingPreview = false;
		if (data.previewError || !data.preview) {
			error = data.previewError ?? 'Could not read your entries. Try again.';
			return;
		}
		if (requestDate !== startDate) {
			requestDate = startDate;
			requestId = crypto.randomUUID();
		}
		step = 2;
	}

	async function startFresh() {
		if (submitting || !online) return;
		submitting = true;
		error = null;
		try {
			// Entries typed offline reach the server first, so the reset moves them with the rest.
			const pending = await getPendingCount().catch(() => 0);
			if (pending > 0) {
				savingFirst = pending;
				await flushQueue().catch(() => 0);
				const left = await getPendingCount().catch(() => 0);
				savingFirst = null;
				if (left > 0) {
					error = `${plural(left, 'entry is', 'entries are')} still waiting to save. Check your connection and try again.`;
					return;
				}
			}
			const res = await fetch('/api/fresh-start', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ request_id: requestId, start_date: startDate })
			}).catch(() => null);
			if (!res) {
				error = 'The connection dropped. Nothing changed yet. Tap Start fresh to try again.';
				return;
			}
			const body = (await res.json().catch(() => null)) as
				| { id: string; start_date: string; moved_count: number; needs_opening_balance: boolean; message?: string }
				| { code?: string; message?: string }
				| null;
			if (!res.ok || !body || !('id' in body)) {
				error = (body && 'message' in body && body.message) || 'Could not start fresh. Try again.';
				// A definite answer from the server ends this attempt; a new tap gets a new id.
				requestId = crypto.randomUUID();
				return;
			}
			result = body;
			step = 3;
		} finally {
			savingFirst = null;
			submitting = false;
		}
	}

	async function saveBalance() {
		if (!result || balancePaise === null || saving) return;
		saving = true;
		error = null;
		const res = await fetch(`/api/fresh-start/${result.id}/opening-balance`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ balance_paise: balancePaise })
		}).catch(() => null);
		saving = false;
		if (!res) {
			error = "You're offline. Try again once you're back online, or skip for now.";
			return;
		}
		if (!res.ok) {
			const body = (await res.json().catch(() => null)) as { message?: string } | null;
			error = body?.message ?? 'Could not save your balance. Try again.';
			return;
		}
		await finish();
	}

	async function finish() {
		if (!result) return;
		await goto(`/?fresh=${result.id}`, { invalidateAll: true });
	}
</script>

<svelte:window ononline={() => (online = true)} onoffline={() => (online = false)} />
<svelte:head><title>Fresh start · Keel</title></svelte:head>

<div class="page">
	{#if step !== 3}
		<a class="back" href="/settings"><ChevronLeft size={18} aria-hidden="true" /> Settings</a>
	{/if}

	{#if !data.isAdmin}
		<h1>Start a fresh cycle</h1>
		<p class="muted">Only a household admin can start fresh. Ask them to do it from Settings.</p>
	{:else if step === 1}
		<h1>Start a fresh cycle</h1>
		<fieldset class="choices">
			<legend class="sr-only">When should your new cycle start?</legend>
			<label class="choice">
				<input type="radio" name="when" value="today" bind:group={choice} />
				<span>Today, {data.todayLabel}</span>
			</label>
			{#if data.cycleStart !== data.today}
				<label class="choice">
					<input type="radio" name="when" value="cycle" bind:group={choice} />
					<span>Start of this cycle, {data.cycleStartLabel}</span>
				</label>
			{/if}
			<label class="choice">
				<input type="radio" name="when" value="pick" bind:group={choice} />
				<span>Pick a date</span>
			</label>
		</fieldset>

		{#if choice === 'pick'}
			<div class="field">
				<label for="fs-date">Start date</label>
				<input id="fs-date" type="date" min={data.cycleStart} max={data.today} bind:value={picked} />
			</div>
		{/if}
		<p class="muted">Entries from that date on stay in your new cycle.</p>

		{#if error}<p class="soft-error" role="alert">{error}</p>{/if}
		<div class="footer">
			<button class="primary" onclick={toConfirm} disabled={loadingPreview || !dateOk}>
				{#if loadingPreview}<Spinner size={18} label="Loading" />{:else}Continue{/if}
			</button>
		</div>
	{:else if step === 2 && data.preview}
		{@const p = data.preview}
		<h1>Start fresh from {formatShortDay(startDate)}?</h1>
		<p class="lead">
			{plural(p.entries, 'entry', 'entries')}{p.to_sort > 0 ? ` and ${plural(p.to_sort, 'item', 'items')} waiting to be sorted` : ''}
			will be archived. Your recurring items, categories and settings stay.{p.members > 0 ? ' Household members stay.' : ''}
		</p>
		<p class="muted">You can undo this until {data.undoUntilLabel}.</p>

		{#if savingFirst !== null}
			<p class="muted" role="status">Saving {plural(savingFirst, 'entry', 'entries')} first</p>
		{/if}
		{#if !online}<p class="soft-error" role="alert">Fresh start needs a connection.</p>{/if}
		{#if error}<p class="soft-error" role="alert">{error}</p>{/if}

		<div class="footer">
			<button class="primary" onclick={startFresh} disabled={submitting || !online}>
				{#if submitting}<Spinner size={18} label="Starting fresh" />{:else}Start fresh{/if}
			</button>
			<button class="link" onclick={() => { error = null; step = 1; }} disabled={submitting}>Not now</button>
		</div>
	{:else if step === 3 && result}
		<h1>Fresh start. Your recurring items are ready.</h1>
		<MoneyField
			id="fs-balance"
			label="What's in your account now?"
			bind:paise={balancePaise}
			bind:raw={balanceRaw}
			bind:belowZero
		/>
		<p class="muted" aria-live="polite">
			{#if balancePaise !== null}Your new cycle starts at {formatPaise(balancePaise)}.{/if}
			{#if result.moved_count > 0}
				Includes {plural(result.moved_count, 'entry', 'entries')} since {formatShortDay(result.start_date)}.
			{/if}
		</p>

		{#if error}<p class="soft-error" role="alert">{error}</p>{/if}
		<div class="footer">
			<button class="primary" onclick={saveBalance} disabled={saving || balancePaise === null}>
				{#if saving}<Spinner size={18} label="Saving" />{:else}Save{/if}
			</button>
			<button class="link" onclick={finish} disabled={saving}>Skip for now</button>
		</div>
	{/if}
</div>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
		padding: var(--space-4) var(--space-4) calc(var(--nav-height, 64px) + 140px);
		max-width: 560px;
		margin: 0 auto;
	}

	h1 {
		font-size: 1.375rem;
		line-height: 1.3;
	}

	.back {
		display: inline-flex;
		align-items: center;
		min-height: var(--tap-target);
		color: var(--color-text-muted);
		text-decoration: none;
		font-size: 0.9375rem;
	}

	.lead {
		font-size: 1rem;
		line-height: 1.5;
	}

	.muted {
		font-size: 0.875rem;
		line-height: 1.5;
		color: var(--color-text-muted);
	}

	.choices {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		border: none;
		padding: 0;
		margin: 0;
	}

	.choice {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		min-height: var(--tap-target);
		padding: 0 var(--space-4);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface);
		cursor: pointer;
	}

	.choice input {
		width: 20px;
		height: 20px;
		margin: 0;
		accent-color: var(--color-gold);
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.field label {
		font-weight: 600;
	}

	.field input {
		min-height: var(--tap-target);
		padding: 0 var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface);
		color: var(--color-text);
		font: inherit;
	}

	/* Sticky confirm (UI-03): the action stays above the nav and the keyboard. */
	.footer {
		position: sticky;
		bottom: calc(var(--nav-height, 64px) + var(--space-2));
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-3) 0;
		background: var(--color-bg);
	}

	.primary {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: var(--tap-target);
		border: none;
		border-radius: var(--radius-full);
		background: var(--color-gold);
		color: var(--color-ink);
		font: inherit;
		font-weight: 600;
		cursor: pointer;
	}

	.primary:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.link {
		min-height: var(--tap-target);
		border: none;
		background: transparent;
		color: var(--color-text-muted);
		font: inherit;
		text-decoration: underline;
		cursor: pointer;
	}

	.soft-error {
		font-size: 0.875rem;
		color: var(--color-clay);
	}

	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
	}
</style>
