<script lang="ts">
	// Settle up as a popup: one number in, one button out. The real balance sits
	// at the top and Settle is pinned right under it, above the keyboard, so the
	// action can't scroll out of reach. Same shell as the add sheet.
	import { untrack } from 'svelte';
	import { X } from 'lucide-svelte';
	import { fly, fade } from 'svelte/transition';
	import { invalidateAll } from '$app/navigation';
	import Spinner from './Spinner.svelte';
	import MoneyField from './MoneyField.svelte';
	import { keyboardAware } from '$lib/utils/keyboard';
	import { focusTrap, lockScroll } from '$lib/utils/sheet';
	import { formatDisplayDate } from '$lib/utils/date';
	import { cycleLabel, formatShortDay, addDaysYmd } from '$lib/time/ist';
	import type { SettleState, SettleTarget } from '$lib/server/queries/periods';
	import { formatPaise, formatPaiseLedger, formatAmountInput } from '$lib/utils/money';

	interface Props {
		open: boolean;
		target: SettleTarget; // the cycle the server will settle
		state: SettleState;
		onclose: () => void;
		onsettled: () => void | Promise<void>;
	}

	let { open, target, state: settleState, onclose, onsettled }: Props = $props();

	let estimatePaise = $derived(target.estimate_paise);
	let settledAt = $derived(target.harboured_at);
	let periodEnd = $derived(target.period_end);
	let label = $derived(cycleLabel(target.period_start, target.period_end));
	let overdue = $derived(settleState === 'overdue');

	const reduce = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

	let balanceInput = $state('');
	let belowZero = $state(false); // overdrawn account: the real balance is negative
	let submitting = $state(false);
	let error = $state<string | null>(null);

	// Fresh, empty form each time it opens. No prefill: editing a prefilled
	// number fights the user (digits land in front of the old figure). Keel's
	// count sits right above as the reference, one tap away if it matches.
	$effect(() => {
		if (!open) return;
		untrack(() => {
			balanceInput = '';
			belowZero = false;
			error = null;
		});
	});

	function useKeelCount() {
		balanceInput = formatAmountInput((Math.abs(estimatePaise) / 100).toString());
		belowZero = estimatePaise < 0;
	}

	let enteredPaise = $state<number | null>(null); // MoneyField fills it from the typed text and the check
	let drift = $derived(enteredPaise === null ? null : enteredPaise - estimatePaise);
	let daysLeft = $derived.by(() => {
		const today = new Date();
		today.setHours(0, 0, 0, 0);
		return Math.round((new Date(`${periodEnd}T00:00:00`).getTime() - today.getTime()) / 86_400_000);
	});

	async function settle() {
		if (enteredPaise === null || submitting) return;
		submitting = true;
		error = null;
		const res = await fetch(`/api/periods/${target.id}/harbour`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ closing_balance_paise: enteredPaise, expected_settle_seq: target.settle_seq })
		}).catch(() => null);
		submitting = false;
		if (!res) {
			error = "You're offline. Try again once you're back online.";
			return;
		}
		if (!res.ok) {
			if (res.status === 409) {
				const body = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
				if (body?.code === 'settle_conflict') {
					// Someone else settled first: show the new count and keep the sheet open.
					error = body.message ?? 'Someone just settled this cycle. Here are the new numbers.';
					await invalidateAll();
				} else {
					error = body?.message ?? 'That cycle is closed. Settle the current one.';
					await invalidateAll();
					setTimeout(onclose, 2000);
				}
			} else {
				error = 'Could not settle. Try again.';
			}
			return;
		}
		await onsettled();
	}

	function onSubmit(e: SubmitEvent) {
		e.preventDefault();
		void settle();
	}
</script>

{#if open}
	<div
		class="backdrop"
		role="button"
		tabindex="-1"
		aria-label="Close"
		onclick={onclose}
		onkeydown={(e) => e.key === 'Escape' && onclose()}
		transition:fade={{ duration: reduce ? 0 : 150 }}
	></div>

	<div
		class="sheet"
		role="dialog"
		aria-modal="true"
		aria-labelledby="settle-title"
		tabindex="-1"
		use:focusTrap
		use:lockScroll
		use:keyboardAware
		onkeydown={(e) => e.key === 'Escape' && onclose()}
		transition:fly={{ y: 40, duration: reduce ? 0 : 240 }}
	>
		<div class="sheet-header">
			<h2 id="settle-title" class="sheet-title">{overdue ? `Settle ${label}` : 'Settle up'}</h2>
			<button class="icon-btn" onclick={onclose} aria-label="Close">
				<X size={20} />
			</button>
		</div>

		<form class="sheet-form" onsubmit={onSubmit} novalidate>
			<div class="sheet-body">
				<div class="count-row">
					<span class="count-label">Keel's count</span>
					<span class="count-val money">{formatPaise(estimatePaise)}</span>
				</div>
				{#if estimatePaise < 0}
					<p class="hint">
						Below zero usually means your starting balance or some income was never added. Type
						what your bank shows and Keel fixes it.
					</p>
				{/if}

				<MoneyField
					id="settle-balance"
					label="What's in your bank right now?"
					bind:paise={enteredPaise}
					bind:raw={balanceInput}
					bind:belowZero
				>
					{#snippet actions()}
						{#if !balanceInput && estimatePaise !== 0}
							<button type="button" class="same-btn" onclick={useKeelCount}>Same as Keel's count</button>
						{/if}
					{/snippet}
				</MoneyField>

				<div class="drift" aria-live="polite">
					{#if drift === 0}
						Spot on. Nothing to fix.
					{:else if drift !== null}
						Difference <strong class="money">{drift > 0 ? '+' : '−'}{formatPaiseLedger(Math.abs(drift))}</strong>.
						Keel saves it as one Uncategorized entry, so nothing breaks.
					{/if}
				</div>

				{#if overdue}
					<p class="hint">
						This closes {label}. Entries from {formatShortDay(addDaysYmd(periodEnd, 1))} on count toward the next cycle.
					</p>
				{:else if settledAt}
					<p class="hint">
						You settled this on {formatShortDay(settledAt.slice(0, 10))}. Settling again records only the new gap.
					</p>
				{:else if daysLeft > 2}
					<p class="hint">Settle any time. This cycle still runs until {formatDisplayDate(periodEnd)}.</p>
				{/if}
			</div>

			<div class="sheet-footer">
				{#if error}
					<p class="soft-error" role="alert">{error}</p>
				{/if}
				<button type="submit" class="submit-btn" disabled={submitting || enteredPaise === null}>
					{#if submitting}
						<Spinner size={18} label="Settling" />
					{:else if overdue}
						Settle {label}
					{:else}
						{settledAt ? 'Settle again' : 'Settle'}
					{/if}
				</button>
			</div>
		</form>
	</div>
{/if}

<style>
	.backdrop {
		position: fixed;
		inset: 0;
		background: rgba(12, 35, 64, 0.4);
		z-index: var(--z-sheet);
	}

	/* Sits on the keyboard (--kb-inset) and shrinks to the visible area
	   (--vv-height), both set by keyboardAware. Only the body scrolls. */
	.sheet {
		position: fixed;
		bottom: var(--kb-inset, 0px);
		left: 0;
		right: 0;
		display: flex;
		flex-direction: column;
		max-width: 560px;
		margin: 0 auto;
		background: var(--color-surface);
		border-radius: var(--radius-lg) var(--radius-lg) 0 0;
		z-index: calc(var(--z-sheet) + 1);
		max-height: min(90dvh, calc(var(--vv-height, 100dvh) - var(--space-4)));
		overflow: hidden;
	}

	.sheet-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: var(--space-4) var(--space-6);
		border-bottom: 1px solid var(--color-border);
	}

	.sheet-title {
		font-weight: 600;
		font-size: 1rem;
	}

	.sheet-form {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-height: 0;
	}

	.sheet-body {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
		padding: var(--space-5) var(--space-6);
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		-webkit-overflow-scrolling: touch;
	}

	.sheet-footer {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-3) var(--space-6) max(var(--space-3), env(safe-area-inset-bottom, 0px));
		border-top: 1px solid var(--color-border);
		background: var(--color-surface);
	}

	.sheet:global([data-keyboard]) .sheet-footer {
		padding-bottom: var(--space-3);
	}

	.count-row {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-3);
	}

	.count-label {
		font-size: 0.875rem;
		color: var(--color-text-muted);
	}

	.count-val {
		font-size: 1.125rem;
		font-weight: 600;
		color: var(--color-text-muted);
		font-variant-numeric: tabular-nums lining-nums;
	}








	.same-btn {
		min-height: var(--tap-target);
		padding: 0 var(--space-4);
		border: 1px dashed var(--color-border);
		border-radius: var(--radius-full);
		background: transparent;
		color: var(--color-text-muted);
		font-family: inherit;
		font-size: 0.875rem;
		cursor: pointer;
	}


	/* Reserve one line so the layout doesn't jump as the difference appears. */
	.drift {
		min-height: 1.5em;
		font-size: 0.875rem;
		line-height: 1.5;
		color: var(--color-text-muted);
	}

	.drift strong {
		color: var(--color-text);
	}

	.hint {
		font-size: 0.8125rem;
		line-height: 1.5;
		color: var(--color-text-subtle);
	}

	/* Errors read as a calm note beside the action, not an alarm. */
	.soft-error {
		padding: var(--space-2) var(--space-3);
		border-radius: var(--radius-md);
		background: color-mix(in srgb, var(--color-clay) 10%, transparent);
		color: var(--color-clay);
		font-size: 0.875rem;
	}

	.icon-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		width: var(--tap-target);
		height: var(--tap-target);
		border: none;
		background: transparent;
		color: var(--color-text-muted);
		border-radius: var(--radius-full);
		cursor: pointer;
	}

	.submit-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 100%;
		height: 52px;
		background: var(--color-gold);
		color: var(--color-ink);
		font-family: inherit;
		font-weight: 700;
		font-size: 1rem;
		border: none;
		border-radius: var(--radius-md);
		cursor: pointer;
	}

	.submit-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}
</style>
