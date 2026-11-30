<script lang="ts">
	import { ChevronLeft } from 'lucide-svelte';
	import { goto, invalidateAll } from '$app/navigation';
	import Spinner from '$lib/components/Spinner.svelte';
	import ConfirmDialog from '$lib/components/ConfirmDialog.svelte';
	import { formatPaiseLedger } from '$lib/utils/money';
	import { formatDisplayDate } from '$lib/utils/date';
	import { toast } from '$lib/stores/toast';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	let undoing = $state(false);
	let deleting = $state(false);
	let confirmOpen = $state(false);
	let error = $state<string | null>(null);

	const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

	// Entries by month, newest month first. Read-only: no edit or delete controls here.
	let months = $derived.by(() => {
		const map = new Map<string, typeof data.entries>();
		for (const e of data.entries) {
			const key = e.occurred_at.slice(0, 7);
			map.set(key, [...(map.get(key) ?? []), e]);
		}
		return [...map.entries()].map(([key, rows]) => {
			const [y, m] = key.split('-').map(Number);
			return { key, label: `${MONTHS[m - 1]} ${y}`, rows };
		});
	});

	function signed(paise: number): string {
		return `${paise > 0 ? '+' : paise < 0 ? '−' : ''}${formatPaiseLedger(Math.abs(paise))}`;
	}

	async function undo() {
		if (undoing) return;
		undoing = true;
		error = null;
		const res = await fetch(`/api/fresh-start/${data.id}/undo`, { method: 'POST' }).catch(() => null);
		undoing = false;
		if (!res) {
			error = "You're offline. Try again once you're back online.";
			return;
		}
		if (!res.ok) {
			const body = (await res.json().catch(() => null)) as { message?: string } | null;
			error = body?.message ?? 'Could not undo. Try again.';
			return;
		}
		toast.show({ message: 'Fresh start undone. Your old entries are back.', duration: 5000 });
		await goto('/', { invalidateAll: true });
	}

	async function purge() {
		confirmOpen = false;
		deleting = true;
		error = null;
		const res = await fetch(`/api/fresh-start/${data.id}/archive`, {
			method: 'DELETE',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ confirm: true })
		}).catch(() => null);
		deleting = false;
		if (!res) {
			error = "You're offline. Try again once you're back online.";
			return;
		}
		if (!res.ok) {
			const body = (await res.json().catch(() => null)) as { message?: string } | null;
			error = body?.message ?? 'Could not delete. Try again.';
			return;
		}
		await invalidateAll();
		await goto('/settings/past-cycles', { invalidateAll: true });
	}
</script>

<svelte:head><title>Past cycle · Keel</title></svelte:head>

<div class="page">
	<a class="back" href="/settings/past-cycles"><ChevronLeft size={18} aria-hidden="true" /> Past cycles</a>
	<h1>{data.range}</h1>
	<p class="muted">{data.entryCount} {data.entryCount === 1 ? 'entry' : 'entries'} · read only</p>

	<div class="actions">
		<a class="btn" href="/api/fresh-start/{data.id}/export?format=csv" download>Export CSV</a>
		{#if data.isAdmin && data.canUndo}
			<button class="btn" onclick={undo} disabled={undoing || deleting}>
				{#if undoing}<Spinner size={18} label="Undoing" />{:else}Undo fresh start{/if}
			</button>
		{/if}
	</div>
	{#if data.isAdmin && data.canUndo}
		<p class="muted">You can undo until {data.undoUntil}.</p>
	{/if}
	{#if error}<p class="soft-error" role="alert">{error}</p>{/if}

	<section aria-label="Totals by category">
		<h2>By category</h2>
		<ul class="rows">
			{#each data.totals as t (t.category_id)}
				<li class="row">
					<span>{t.name} <span class="muted">· {t.entries}</span></span>
					<span class="money">{signed(t.income_paise - t.expense_paise)}</span>
				</li>
			{/each}
		</ul>
	</section>

	<section aria-label="Entries by month">
		<h2>By month</h2>
		{#each months as m (m.key)}
			<details class="month">
				<summary>{m.label} <span class="muted">· {m.rows.length} {m.rows.length === 1 ? 'entry' : 'entries'}</span></summary>
				<ul class="rows">
					{#each m.rows as e (e.id)}
						<li class="row">
							<span class="desc">
								{e.description || data.categoryNames[e.category_id] || 'Entry'}
								<span class="muted">{formatDisplayDate(e.occurred_at.slice(0, 10))}</span>
							</span>
							<span class="money">{signed(e.amount_paise)}</span>
						</li>
					{/each}
				</ul>
			</details>
		{/each}
	</section>

	{#if data.settles.length > 0}
		<section aria-label="Settle history">
			<h2>Settle history</h2>
			<ul class="rows">
				{#each data.settles as s (s.period_start)}
					<li class="row">
						<span>{formatDisplayDate(s.period_start)} to {formatDisplayDate(s.period_end)}</span>
						{#if s.closing_balance_paise !== null}
							<span class="money">{formatPaiseLedger(s.closing_balance_paise)}</span>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	{#if data.isAdmin}
		<div class="danger">
			<button class="btn btn-danger" onclick={() => (confirmOpen = true)} disabled={deleting || undoing}>
				{#if deleting}<Spinner size={18} label="Deleting" />{:else}Delete permanently{/if}
			</button>
		</div>
	{/if}
</div>

<ConfirmDialog
	open={confirmOpen}
	title="Delete this archive for good?"
	message="{data.entryCount} {data.entryCount === 1 ? 'entry' : 'entries'} from {data.range} will be erased. This cannot be undone."
	confirmLabel="Delete for good"
	cancelLabel="Keep it"
	onconfirm={purge}
	oncancel={() => (confirmOpen = false)}
/>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
		padding: var(--space-4) var(--space-4) calc(var(--nav-height, 64px) + var(--space-8));
		max-width: 560px;
		margin: 0 auto;
	}
	h1 {
		font-size: 1.375rem;
	}
	h2 {
		font-size: 1rem;
		margin-bottom: var(--space-2);
	}
	.back {
		display: inline-flex;
		align-items: center;
		min-height: var(--tap-target);
		color: var(--color-text-muted);
		text-decoration: none;
		font-size: 0.9375rem;
	}
	.muted {
		font-size: 0.875rem;
		color: var(--color-text-muted);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}
	.btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: var(--tap-target);
		padding: 0 var(--space-4);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-full);
		background: var(--color-surface);
		color: var(--color-text);
		font: inherit;
		font-weight: 600;
		text-decoration: none;
		cursor: pointer;
	}
	.btn:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}
	.btn-danger {
		color: var(--color-clay);
		border-color: var(--color-clay);
	}
	.danger {
		margin-top: var(--space-6);
	}
	.soft-error {
		font-size: 0.875rem;
		color: var(--color-clay);
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.row {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-3);
		min-height: var(--tap-target);
		padding: var(--space-2) 0;
		border-bottom: 1px solid var(--color-border);
		font-size: 0.9375rem;
	}
	.desc {
		display: flex;
		flex-direction: column;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.month summary {
		display: flex;
		align-items: center;
		min-height: var(--tap-target);
		cursor: pointer;
		font-weight: 600;
	}
</style>
