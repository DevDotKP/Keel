<script lang="ts">
	// Edit one category in a popup: labelled fields, one Save button under them.
	// Replaces the row of unlabelled boxes that hid the category name.
	import { untrack } from 'svelte';
	import { X, Archive, Trash2 } from 'lucide-svelte';
	import { fly, fade } from 'svelte/transition';
	import Spinner from './Spinner.svelte';
	import { keyboardAware } from '$lib/utils/keyboard';
	import { focusTrap, lockScroll } from '$lib/utils/sheet';
	import { parseToPaise, formatAmountInput, formatAmountField } from '$lib/utils/money';
	import type { Category, CategoryBucket, CategoryKind } from '$lib/types';

	interface Props {
		open: boolean;
		category: Category | null; // null = a new category
		kind: CategoryKind; // the kind a new category gets
		parents: Array<{ id: string; name: string }>;
		busy: boolean;
		error: string | null;
		onclose: () => void;
		onsave: (id: string | null, body: Record<string, unknown>) => void | Promise<void>;
		onarchive: (id: string) => void | Promise<void>;
		ondelete: (id: string) => void;
	}

	let { open, category, kind, parents, busy, error, onclose, onsave, onarchive, ondelete }: Props = $props();

	const COLORS = [
		'#E07B54', '#E0A82E', '#5FA85D', '#2F7E72',
		'#5B8DD9', '#8B6DBF', '#C2683C', '#A85D5D',
		'#6B7280', '#374151', '#0C2340', '#2F4858'
	];

	const reduce = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

	let name = $state('');
	let bucket = $state<CategoryBucket>('flexible');
	let budget = $state('');
	let reserve = $state('');
	let color = $state('#6B7280');
	let parent = $state('');

	const toField = (paise: number) => (paise > 0 ? formatAmountInput((paise / 100).toString()) : '');

	// Load the fields each time the sheet opens, for a category or for a new one.
	$effect(() => {
		if (!open) return;
		const c = category;
		untrack(() => {
			name = c?.name ?? '';
			bucket = c?.bucket ?? 'flexible';
			budget = c ? toField(c.budget_paise) : '';
			reserve = c ? toField(c.daily_reserve_paise) : '';
			color = c?.color ?? '#6B7280';
			parent = c?.parent_id ?? '';
		});
	});

	let isNew = $derived(category === null);
	let isExpense = $derived((category?.kind ?? kind) === 'expense');
	let canSave = $derived(name.trim().length > 0 && !busy);

	function submit(e: SubmitEvent) {
		e.preventDefault();
		if (!canSave) return;
		const body: Record<string, unknown> = { name: name.trim(), color };
		if (isExpense) {
			body.bucket = bucket;
			body.budget_paise = parseToPaise(budget) ?? 0;
			body.daily_reserve_paise = bucket === 'committed' ? (parseToPaise(reserve) ?? 0) : 0;
		}
		if (isNew) {
			body.kind = kind;
			body.parent_id = isExpense ? parent || null : null;
			if (!isExpense) body.bucket = 'flexible';
		}
		void onsave(category?.id ?? null, body);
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
		aria-labelledby="cat-sheet-title"
		tabindex="-1"
		use:focusTrap
		use:lockScroll
		use:keyboardAware
		onkeydown={(e) => e.key === 'Escape' && onclose()}
		transition:fly={{ y: 40, duration: reduce ? 0 : 240 }}
	>
		<div class="sheet-header">
			<h2 id="cat-sheet-title" class="sheet-title">{isNew ? (isExpense ? 'New spending category' : 'New income category') : 'Edit category'}</h2>
			<button type="button" class="icon-btn" onclick={onclose} aria-label="Close">
				<X size={20} />
			</button>
		</div>

		<form class="sheet-form" onsubmit={submit} novalidate>
			<div class="sheet-body">
				<div class="field">
					<label for="cat-edit-name" class="field-label">Name</label>
					<input
						id="cat-edit-name"
						type="text"
						maxlength="50"
						placeholder={isNew ? (isExpense ? 'e.g. Food' : 'e.g. Freelance') : ''}
						bind:value={name}
						autocomplete="off"
					/>
				</div>

				{#if isNew && isExpense && parents.length > 0}
					<div class="field">
						<label for="cat-edit-parent" class="field-label">Group under (optional)</label>
						<select id="cat-edit-parent" bind:value={parent}>
							<option value="">Nothing, keep it on its own</option>
							{#each parents as p}
								<option value={p.id}>{p.name}</option>
							{/each}
						</select>
					</div>
				{/if}

				{#if isExpense}
					<fieldset class="field">
						<legend class="field-label">What kind of spending is this?</legend>
						<div class="choice-row" role="radiogroup">
							<label class="choice" class:active={bucket === 'flexible'}>
								<input type="radio" name="bucket" value="flexible" bind:group={bucket} />
								<span class="choice-title">Everyday</span>
								<span class="choice-sub">Food, travel, shopping. Varies each week.</span>
							</label>
							<label class="choice" class:active={bucket === 'committed'}>
								<input type="radio" name="bucket" value="committed" bind:group={bucket} />
								<span class="choice-title">Fixed bill</span>
								<span class="choice-sub">Rent, EMI, subscriptions. Same each cycle.</span>
							</label>
						</div>
					</fieldset>

					<div class="field">
						<label for="cat-edit-budget" class="field-label">Limit for this cycle</label>
						<div class="amount-row">
							<span class="currency" aria-hidden="true">₹</span>
							<input
								id="cat-edit-budget"
								type="text"
								inputmode="decimal"
								class="money"
								placeholder="No limit"
								value={budget}
								oninput={(e) => (budget = formatAmountField(e.currentTarget))}
							/>
						</div>
						<p class="help">Keel tells you when you get close. Leave empty for no limit.</p>
					</div>

					{#if bucket === 'committed'}
						<div class="field">
							<label for="cat-edit-reserve" class="field-label">Set aside each day</label>
							<div class="amount-row">
								<span class="currency" aria-hidden="true">₹</span>
								<input
									id="cat-edit-reserve"
									type="text"
									inputmode="decimal"
									class="money"
									placeholder="0"
									value={reserve}
									oninput={(e) => (reserve = formatAmountField(e.currentTarget))}
								/>
								<span class="per-day">a day</span>
							</div>
							<p class="help">Keel holds this back from what you can safely spend, so the bill is covered when it lands.</p>
						</div>
					{/if}
				{/if}

				<fieldset class="field">
					<legend class="field-label">Colour</legend>
					<div class="color-grid" role="radiogroup" aria-label="Choose a colour">
						{#each COLORS as c}
							<label class="color-swatch">
								<input type="radio" name="cat-color" value={c} bind:group={color} />
								<span class="swatch" class:selected={color === c} style="background:{c}"></span>
								<span class="sr-only">{c}</span>
							</label>
						{/each}
					</div>
				</fieldset>

				{#if category}
					<div class="danger-row">
						<button type="button" class="quiet-btn" onclick={() => onarchive(category.id)} disabled={busy}>
							<Archive size={16} aria-hidden="true" /> Archive
						</button>
						<button type="button" class="quiet-btn danger" onclick={() => ondelete(category.id)} disabled={busy}>
							<Trash2 size={16} aria-hidden="true" /> Delete
						</button>
					</div>
					<p class="help">Archive hides it from pickers and keeps your history. Delete removes it for good.</p>
				{/if}
			</div>

			<div class="sheet-footer">
				{#if error}
					<p class="soft-error" role="alert">{error}</p>
				{/if}
				<button type="submit" class="submit-btn" disabled={!canSave}>
					{#if busy}<Spinner size={18} label="Saving" />{:else}{isNew ? 'Add category' : 'Save'}{/if}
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
	.icon-btn {
		min-width: var(--tap-target);
		min-height: var(--tap-target);
		display: grid;
		place-items: center;
		border: none;
		background: transparent;
		color: var(--color-text-muted);
		cursor: pointer;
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
		gap: var(--space-5);
		padding: var(--space-5) var(--space-6);
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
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
	.field {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		border: none;
		padding: 0;
		margin: 0;
		min-width: 0;
	}
	.field-label {
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-text);
		padding: 0;
	}
	input[type='text'] {
		min-height: var(--tap-target);
		padding: 0 var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface-subtle);
		color: var(--color-text);
		font-family: inherit;
		font-size: 1rem;
		width: 100%;
		min-width: 0;
	}
	select {
		min-height: var(--tap-target);
		padding: 0 var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface-subtle);
		color: var(--color-text);
		font-family: inherit;
		font-size: 1rem;
		width: 100%;
	}
	.color-grid {
		display: grid;
		grid-template-columns: repeat(6, 1fr);
		gap: var(--space-2);
	}
	.color-swatch {
		position: relative;
		display: grid;
		place-items: center;
		min-height: var(--tap-target);
		cursor: pointer;
	}
	.color-swatch input {
		position: absolute;
		opacity: 0;
		inset: 0;
		cursor: pointer;
	}
	.swatch {
		width: 32px;
		height: 32px;
		border-radius: 50%;
		border: 2px solid transparent;
	}
	.swatch.selected {
		border-color: var(--color-text);
		box-shadow: 0 0 0 2px var(--color-surface);
	}
	.amount-row {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}
	.currency,
	.per-day {
		color: var(--color-text-muted);
		font-size: 0.9375rem;
		white-space: nowrap;
	}
	.help {
		font-size: 0.8125rem;
		line-height: 1.5;
		color: var(--color-text-subtle);
	}
	.choice-row {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: var(--space-2);
	}
	.choice {
		position: relative;
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		cursor: pointer;
		min-height: var(--tap-target);
	}
	.choice.active {
		border-color: var(--color-gold);
		background: color-mix(in srgb, var(--color-gold) 10%, transparent);
	}
	.choice input {
		position: absolute;
		opacity: 0;
		inset: 0;
		cursor: pointer;
	}
	.choice-title {
		font-weight: 600;
		font-size: 0.9375rem;
	}
	.choice-sub {
		font-size: 0.8125rem;
		line-height: 1.4;
		color: var(--color-text-muted);
	}
	.danger-row {
		display: flex;
		gap: var(--space-3);
	}
	.quiet-btn {
		flex: 1;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-2);
		min-height: var(--tap-target);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--color-text);
		font-family: inherit;
		font-size: 0.9375rem;
		cursor: pointer;
	}
	.quiet-btn.danger {
		color: var(--color-clay);
	}
	.quiet-btn:disabled {
		opacity: 0.5;
	}
	.submit-btn {
		height: 52px;
		border: none;
		border-radius: var(--radius-md);
		background: var(--color-gold);
		color: var(--color-ink);
		font-family: inherit;
		font-size: 1rem;
		font-weight: 600;
		cursor: pointer;
	}
	.submit-btn:disabled {
		opacity: 0.5;
	}
	.soft-error {
		padding: var(--space-2) var(--space-3);
		border-radius: var(--radius-md);
		background: color-mix(in srgb, var(--color-clay) 10%, transparent);
		color: var(--color-clay);
		font-size: 0.875rem;
	}
</style>
