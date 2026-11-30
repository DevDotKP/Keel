<script lang="ts">
	// One amount field for "type what your bank shows": the big amount-first input,
	// caret-safe digit grouping, the in-words line and the explicit below-zero check.
	// Settle and Fresh Start share it. `paise` is the parsed value (null when empty),
	// negative only through the check, never a typed minus (iOS decimal pad has none).
	import type { Snippet } from 'svelte';
	import BelowZeroCheck from './BelowZeroCheck.svelte';
	import { parseToPaise, amountInWordsIndian, formatAmountField } from '$lib/utils/money';

	interface Props {
		id: string;
		label: string;
		paise?: number | null;
		raw?: string;
		belowZero?: boolean;
		actions?: Snippet;
	}

	let {
		id,
		label,
		paise = $bindable(null),
		raw = $bindable(''),
		belowZero = $bindable(false),
		actions
	}: Props = $props();

	let abs = $derived(parseToPaise(raw));

	$effect(() => {
		paise = abs === null ? null : abs === 0 ? 0 : belowZero ? -abs : abs;
	});

	let words = $derived(paise === null ? '' : amountInWordsIndian(paise));
</script>

<div class="field">
	<label for={id} class="field-label">{label}</label>
	<div class="amount-row">
		<span class="currency" aria-hidden="true">{belowZero ? '−₹' : '₹'}</span>
		<input
			{id}
			type="text"
			inputmode="decimal"
			enterkeyhint="go"
			placeholder="0"
			value={raw}
			oninput={(e) => (raw = formatAmountField(e.currentTarget))}
			class="amount-input money"
			autocomplete="off"
		/>
	</div>
	{#if paise !== null && words}
		<p class="words">{paise < 0 ? 'Minus ' : ''}{words}</p>
	{/if}
	<div class="field-actions">
		<BelowZeroCheck id="{id}-below-zero" bind:checked={belowZero} />
		{@render actions?.()}
	</div>
</div>

<style>
	.field {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.field-label {
		font-size: 1rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.amount-row {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}

	.currency {
		font-family: var(--font-display);
		font-size: 1.75rem;
		color: var(--color-text-muted);
		line-height: 1;
	}

	.amount-input {
		flex: 1;
		min-width: 0;
		font-family: var(--font-display);
		font-size: 2.25rem;
		font-weight: 700;
		border: none;
		border-bottom: 2px solid var(--color-border);
		border-radius: 0;
		background: transparent;
		padding: var(--space-1) 0;
		color: var(--color-text);
		scroll-margin-block: var(--space-6);
	}

	.amount-input:focus {
		outline: none;
		border-bottom-color: var(--color-gold);
	}

	.field-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2);
	}

	.words {
		font-size: 0.8125rem;
		color: var(--color-text-subtle);
	}
</style>
