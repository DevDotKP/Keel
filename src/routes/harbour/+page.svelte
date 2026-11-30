<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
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

	function periodRange(): string {
		if (!data.period) return '';
		return `${formatDisplayDate(data.period.period_start)} to ${formatDisplayDate(data.period.period_end)}`;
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
		<p class="page-sub">{periodRange()}</p>
	</header>

	<!-- The action first: Keel's count and one button, before the ledger. -->
	<section class="reconcile" aria-label="Settle up">
		<div class="rec-estimate">
			<span class="rec-label">Keel's count</span>
			<span class="rec-estimate-val money">{formatPaise(data.estimatePaise)}</span>
		</div>
		<p class="rec-hint">
			{#if data.openPeriods > 1}
				You haven't settled in {data.openPeriods} cycles. One step closes them all. Nothing lost.
			{:else if data.period?.harboured_at}
				You already settled this cycle. Settle again any time your numbers drift.
			{:else}
				Check your bank app, type what is really there, and Keel squares the difference.
			{/if}
		</p>
		<button class="primary-btn" onclick={() => (settleOpen = true)} disabled={!data.period} aria-haspopup="dialog">
			{data.period?.harboured_at ? 'Settle again' : 'Settle up'}
		</button>
	</section>

	<section class="entries">
		<h2 class="entries-head">What you logged this cycle</h2>
		{#if data.transactions.length === 0}
			<EmptyState heading="Nothing logged yet" body="Add entries, then come back to settle." />
		{:else}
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
		{/if}
	</section>
</div>

{#if data.period}
	<SettleSheet
		open={settleOpen}
		periodId={data.period.id}
		periodEnd={data.period.period_end}
		settledAt={data.period.harboured_at}
		estimatePaise={data.estimatePaise}
		openPeriods={data.openPeriods}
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

	.entries-head {
		font-size: 0.75rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--color-text-subtle);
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
