<script lang="ts">
	import { onMount } from 'svelte';
	import { goto, invalidateAll } from '$app/navigation';
	import Spinner from '$lib/components/Spinner.svelte';
	import { cycleLabel, formatShortDay } from '$lib/time/ist';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import HelpTip from '$lib/components/HelpTip.svelte';
	import SettleSheet from '$lib/components/SettleSheet.svelte';
	import { formatPaise, formatPaiseLedger } from '$lib/utils/money';
	import { formatDisplayDate } from '$lib/utils/date';
	import { toast } from '$lib/stores/toast';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	let settleOpen = $state(false);

	onMount(() => {
		// Funnel event: viewed the settle page. Completion is derived from
		// harboured_at, so views without a matching settle measure abandonment.
		fetch('/api/events', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'settle_view' })
		}).catch(() => {});
	});

	let catById = $derived(new Map(data.categories.map((c) => [c.id, c])));

	let settle = $derived(data.settle);
	let target = $derived(settle?.target ?? null);
	let settleState = $derived(settle?.state ?? 'open');

	let entryCount = $derived(data.transactions.length);
	let entryCountLabel = $derived(entryCount >= 200 ? '200+' : String(entryCount));
	let spentPaise = $derived(data.transactions.reduce((n, t) => (t.amount_paise < 0 ? n - t.amount_paise : n), 0));

	let closingOld = $state(false);
	async function closeOldCycles() {
		if (closingOld) return;
		closingOld = true;
		const res = await fetch('/api/periods/amnesty', { method: 'POST' }).catch(() => null);
		closingOld = false;
		if (!res?.ok) {
			toast.show({ message: 'Could not close old cycles. Try again.', duration: 4000 });
			return;
		}
		toast.show({ message: 'Old cycles closed. Nothing lost.', duration: 4000 });
		await invalidateAll();
	}

	async function onSettled() {
		settleOpen = false;
		toast.show({ message: 'Settled. Keel now matches your bank.', duration: 4000 });
		await goto('/');
	}
</script>

<svelte:head>
	<title>Settle - Keel</title>
</svelte:head>

<div class="harbour-page">
	<header class="page-header">
		<div class="harbour-title-row">
			<h1 class="section-head">Settle up</h1>
			<HelpTip
				term="Settling"
				text="Type what is really in your bank account. Keel saves any gap as one entry, so a missed expense never breaks your numbers."
			/>
			{#if data.harbourVisits > 0}
				<span class="visits-badge" aria-label="Settled {data.harbourVisits} times">
					settled {data.harbourVisits}{data.harbourVisits === 1 ? ' time' : ' times'}
				</span>
			{/if}
		</div>
		{#if target}
			<p class="page-sub">{cycleLabel(target.period_start, target.period_end)}</p>
		{/if}
	</header>

	<!-- The action first: Keel's count and one button, before the ledger. -->
	<section class="reconcile" aria-label="Settle up">
		{#if target}
			<div class="rec-estimate">
				<span class="rec-label">Keel's count</span>
				<span class="rec-estimate-val money">{formatPaise(target.estimate_paise)}</span>
			</div>
		{/if}
		<p class="rec-hint">
			{#if settleState === 'catch_up' && settle}
				{settle.older_open} {settle.older_open === 1 ? 'cycle is' : 'cycles are'} still open. Close them in one tap. Every entry stays.
			{:else if settleState === 'overdue' && settle?.grace_until}
				This cycle is open until {formatShortDay(settle.grace_until)}. Settle it now and the new cycle starts from your bank balance.
			{:else if settleState === 'settled'}
				You already settled this cycle. Settle again any time your numbers drift.
			{:else}
				Check your bank app, type what is really there, and Keel squares the difference.
			{/if}
		</p>
		{#if settleState === 'catch_up'}
			<button class="primary-btn" onclick={closeOldCycles} disabled={closingOld}>
				{#if closingOld}
					<Spinner size={18} label="Closing" />
				{:else}
					Close old cycles
				{/if}
			</button>
			{#if target}
				<button class="secondary-btn" onclick={() => (settleOpen = true)} aria-haspopup="dialog">
					Settle {cycleLabel(target.period_start, target.period_end)} instead
				</button>
			{/if}
		{:else}
			<button class="primary-btn" onclick={() => (settleOpen = true)} disabled={!target} aria-haspopup="dialog">
				{#if settleState === 'overdue' && target}
					Settle {cycleLabel(target.period_start, target.period_end)}
				{:else if settleState === 'settled'}
					Settle again
				{:else}
					Settle up
				{/if}
			</button>
		{/if}
	</section>

	<section class="entries">
		{#if entryCount === 0}
			<EmptyState heading="Nothing logged yet" body="Add entries, then come back to settle." />
		{:else}
			<details class="entries-fold">
				<summary class="entries-summary">
					<span>{entryCountLabel} {entryCount === 1 ? 'entry' : 'entries'} this cycle · {formatPaise(spentPaise)} spent</span>
					<span class="entries-view">View</span>
				</summary>
				<ul class="ledger">
					{#each data.transactions as tx (tx.id)}
						{@const cat = catById.get(tx.category_id)}
						{@const income = tx.amount_paise >= 0}
						{@const uncategorized = cat?.name === 'Uncategorized' || tx.is_uncategorized_fallback === 1}
						<li class="ledger-row">
							<span class="ledger-main">
								<span class="ledger-desc">{tx.description || cat?.name || 'Expense'}</span>
								<span class="ledger-meta">
									{#if uncategorized}
										<span class="uncat-dot" aria-hidden="true"></span>
									{/if}
									{#if tx.description}
										<span class="ledger-cat">{cat?.name ?? 'Uncategorized'}</span>
										<span class="meta-sep" aria-hidden="true">·</span>
									{/if}
									<span class="ledger-date">{formatDisplayDate(tx.occurred_at)}</span>
								</span>
							</span>
							<span class="money {income ? 'money--income' : 'money--expense'}">
								{income ? '+' : ''}{formatPaiseLedger(Math.abs(tx.amount_paise))}
							</span>
						</li>
					{/each}
				</ul>
			</details>
		{/if}
	</section>
</div>

{#if target}
	<SettleSheet
		open={settleOpen}
		{target}
		state={settleState}
		onclose={() => (settleOpen = false)}
		onsettled={onSettled}
	/>
{/if}

<style>
	.harbour-page {
		padding: var(--space-6);
		display: flex;
		flex-direction: column;
		gap: var(--space-8);
	}

	.page-header {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.page-sub {
		color: var(--color-text-muted);
		font-size: 0.9375rem;
	}

	.harbour-title-row {
		display: flex;
		align-items: center;
		gap: var(--space-3);
	}

	/* Harbour visit count: a warm total, never a streak. */
	.visits-badge {
		display: inline-flex;
		padding: 2px var(--space-3);
		border-radius: var(--radius-full);
		background: var(--color-surface-subtle);
		border: 1px solid var(--color-border);
		font-size: 0.8125rem;
		color: var(--color-text-muted);
		font-variant-numeric: tabular-nums;
	}

	/* Settle card: Keel's count and the one action, above the ledger. */
	.reconcile {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
		padding: var(--space-5);
		background: var(--color-surface-subtle);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
	}

	.rec-estimate {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-3);
	}

	.rec-label {
		font-size: 0.875rem;
		color: var(--color-text-muted);
	}

	.rec-estimate-val {
		font-size: 1.125rem;
		font-weight: 600;
		color: var(--color-text-muted);
		font-variant-numeric: tabular-nums lining-nums;
	}

	.rec-hint {
		font-size: 0.8125rem;
		color: var(--color-text-subtle);
		line-height: 1.4;
	}

	.entries {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}

	.ledger {
		list-style: none;
		display: flex;
		flex-direction: column;
	}

	.ledger-row {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: var(--space-3) 0;
		border-bottom: 1px solid var(--color-border);
	}

	.ledger-main {
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
		flex: 1;
	}

	.ledger-desc {
		font-size: 0.9375rem;
		color: var(--color-text);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.ledger-meta {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		font-size: 0.8125rem;
		color: var(--color-text-subtle);
	}

	/* The one meaningful dot: gold = uncategorized, settle it at Harbour. */
	.uncat-dot {
		flex: none;
		width: 8px;
		height: 8px;
		border-radius: var(--radius-full);
		background: var(--color-gold);
	}

	.ledger-cat {
		color: var(--color-text-muted);
	}

	.meta-sep {
		color: var(--color-text-subtle);
	}

	/* The list stays collapsed so the button sits in the first screen (UX-13). */
	.entries-summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		min-height: var(--tap-target);
		font-size: 0.875rem;
		color: var(--color-text-muted);
		cursor: pointer;
		list-style: none;
	}

	.entries-summary::-webkit-details-marker {
		display: none;
	}

	.entries-view {
		font-weight: 600;
		color: var(--color-text);
	}

	.secondary-btn {
		width: 100%;
		min-height: var(--tap-target);
		background: transparent;
		color: var(--color-text-muted);
		font-family: inherit;
		font-weight: 500;
		font-size: 0.9375rem;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		cursor: pointer;
	}

	.primary-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-2);
		width: 100%;
		height: 52px;
		background: var(--color-gold);
		color: var(--color-ink);
		font-weight: 700;
		font-size: 1rem;
		border: none;
		border-radius: var(--radius-md);
		cursor: pointer;
	}

	.primary-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}

</style>
