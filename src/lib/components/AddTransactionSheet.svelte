<script lang="ts">
	import { Mic, Square, X, Check, Plus, Repeat } from 'lucide-svelte';
	import { fly, fade } from 'svelte/transition';
	import Spinner from './Spinner.svelte';
	import { invalidateAll } from '$app/navigation';
	import { keyboardAware, dismissKeyboard } from '$lib/utils/keyboard';
	import { focusTrap, lockScroll } from '$lib/utils/sheet';
	import { toast } from '$lib/stores/toast';
	import { parseToPaise, formatPaise, formatAmountInput, amountInWordsIndian, formatAmountField } from '$lib/utils/money';
	import { parseFlexDate, nowIso, formatIstTime } from '$lib/utils/date';
	import {
		shouldUseWebSpeech,
		isVoiceSupported,
		captureOnce,
		captureViaRecorder
	} from '$lib/utils/voice/capture';
	import { parse, matchCategory } from '$lib/anchors';
	import type { TransactionDraft, Category, Transaction } from '$lib/types';

	interface Props {
		open: boolean;
		categories: Category[];
		onclose: () => void;
		onsubmit: (draft: Required<TransactionDraft>) => Promise<void>;
		editingTx?: Transaction | null;
		isShared?: boolean; // household account: enables the duplicate-charge guard
		minDate?: string | null; // YYYY-MM-DD: the active ledger's start after a fresh start
	}

	let { open, categories, onclose, onsubmit, editingTx = null, isShared = false, minDate = null }: Props = $props();

	// Family duplicate-charge guard: a recent same-amount entry by another member.
	let duplicate = $state<{ name: string; description: string; amount_paise: number; entered_at: string } | null>(null);
	let dupAcknowledged = $state(false);

	// ── Local state ────────────────────────────────────────────────────────
	let entryKind = $state<'expense' | 'income'>('expense'); // expense or income
	let amountRaw = $state('');
	let categoryId = $state('');
	let description = $state('');
	let note = $state('');
	let showNote = $state(false);
	let occurredAt = $state(nowIso().slice(0, 10)); // YYYY-MM-DD
	let submitting = $state(false);
	let saved = $state(false); // brief success beat before the sheet closes
	let listening = $state(false);
	let transcribing = $state(false);
	let error = $state<string | null>(null);

	// Honour reduced-motion for the open/close transition and the success beat.
	const reduce = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

	// Voice metadata: held between capture and submit for logging.
	let pendingVoice = $state<{ raw_transcript: string; parsed_json: string } | null>(null);
	let categoryManuallySet = $state(false);

	// Inline category creation from the picker.
	let showNewCategory = $state(false);
	let newCatName = $state('');
	let creatingCat = $state(false);
	// Optimistically added categories — merged with the prop so the select is
	// populated immediately after creation, before invalidateAll() propagates.
	let pendingCats = $state<Category[]>([]);

	const voiceSupported = isVoiceSupported();

	// Derived: parsed paise from the amount field
	let amountPaise = $derived(parseToPaise(amountRaw));

	// Merge prop + any optimistically-created categories (deduped by id).
	let allCategories = $derived([
		...categories,
		...pendingCats.filter((p) => !categories.some((c) => c.id === p.id))
	]);

	// Categories matching the chosen kind (income vs spending), minus the fallbacks.
	// Recently used categories float to the top of the picker: with dozens of
	// categories, the handful someone actually uses should cost zero scrolling.
	const RECENT_CATS_KEY = 'keel_recent_cats';

	function readRecents(): string[] {
		try {
			return JSON.parse(localStorage.getItem(RECENT_CATS_KEY) ?? '[]') as string[];
		} catch {
			return [];
		}
	}

	function recordRecent(catId: string) {
		if (!catId) return;
		const next = [catId, ...readRecents().filter((id) => id !== catId)].slice(0, 6);
		try {
			localStorage.setItem(RECENT_CATS_KEY, JSON.stringify(next));
		} catch {
			/* storage full or blocked: recents are a nicety, not a requirement */
		}
	}

	// Re-read recents each time the sheet opens so the ordering stays fresh.
	let recents = $derived(open ? readRecents() : []);

	let pickableCategories = $derived.by(() => {
		const pickable = allCategories.filter(
			(c) =>
				c.kind === entryKind &&
				!c.archived_at &&
				!(c.is_system && (c.name === 'Uncategorized' || c.name === 'Income'))
		);
		const rank = new Map(recents.map((id, i) => [id, i]));
		return pickable.sort((a, b) => {
			const ra = rank.get(a.id) ?? 99;
			const rb = rank.get(b.id) ?? 99;
			return ra !== rb ? ra - rb : a.name.localeCompare(b.name);
		});
	});

	// Categories are tap targets, not a search field: picking one never summons
	// the keyboard. Long lists show the most likely chips first, the rest on
	// demand. The current pick always stays visible, even past the cut.
	const CHIP_LIMIT = 12;
	let showAllCats = $state(false);

	let visibleCats = $derived.by(() => {
		// +1 so the toggle never reads "1 more": just show it.
		if (showAllCats || pickableCategories.length <= CHIP_LIMIT + 1) return pickableCategories;
		const top = pickableCategories.slice(0, CHIP_LIMIT);
		const picked = pickableCategories.find((c) => c.id === categoryId);
		return picked && !top.includes(picked) ? [...top, picked] : top;
	});
	let hiddenCatCount = $derived(pickableCategories.length - visibleCats.length);

	// Switching kind clears a category that no longer matches.
	function setKind(kind: 'expense' | 'income') {
		if (entryKind === kind) return;
		entryKind = kind;
		const stillValid = allCategories.find((c) => c.id === categoryId && c.kind === kind);
		if (!stillValid) categoryId = '';
	}

	// Tap to pick, tap again to unpick (back to Uncategorized).
	function pickCategory(id: string) {
		categoryId = categoryId === id ? '' : id;
		categoryManuallySet = true;
		showNewCategory = false;
		dismissKeyboard();
	}

	function startNewCategory() {
		showNewCategory = true;
	}

	function cancelNewCategory() {
		showNewCategory = false;
		newCatName = '';
	}

	function focusOnMount(node: HTMLInputElement) {
		node.focus();
	}

	// The decimal keypad's Done key puts the keyboard away so the categories
	// show, instead of saving before a category is picked.
	function onAmountKeydown(e: KeyboardEvent) {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		dismissKeyboard();
	}

	// Enter in the new-category field creates the category, not the entry.
	function onNewCatKeydown(e: KeyboardEvent) {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		void createCategoryInline();
	}

	// Create a category inline and select it, without leaving the sheet.
	async function createCategoryInline() {
		const name = newCatName.trim();
		if (!name) return;
		creatingCat = true;
		error = null;
		const res = await fetch('/api/categories', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name, color: '#6B7280', kind: entryKind, bucket: 'flexible' })
		});
		creatingCat = false;
		if (!res.ok) {
			error = res.status === 409 ? 'That category already exists' : 'Could not create category';
			return;
		}
		const created = (await res.json()) as Category;
		// Immediately available in the dropdown — don't wait for invalidateAll().
		pendingCats = [...pendingCats, created];
		categoryId = created.id;
		categoryManuallySet = true;
		invalidateAll(); // background sync; pendingCats dedupes once prop catches up
		showNewCategory = false;
		newCatName = '';
	}

	// ── Stop a recurring item from one of its entries ───────────────────────
	// People open the salary entry to stop the salary, not the recurring page.
	// Only offered while the item still runs (repeats comes from the list query).
	let repeatSource = $derived.by(() => {
		const m = editingTx?.repeats ? editingTx.recurring_source?.match(/^(income|expense):(.+)$/) : null;
		return m ? { kind: m[1] as 'income' | 'expense', id: m[2] } : null;
	});
	let confirmStop = $state(false);
	let stopping = $state(false);

	async function stopRepeating() {
		if (!repeatSource) return;
		stopping = true;
		error = null;
		const path = repeatSource.kind === 'income' ? 'recurring-income' : 'recurring-expenses';
		const res = await fetch(`/api/${path}/${repeatSource.id}`, { method: 'DELETE' }).catch(() => null);
		stopping = false;
		if (!res?.ok) {
			error = 'Could not stop it. Try again.';
			return;
		}
		toast.show({ message: 'Stopped. Past entries stay.' });
		onclose();
		void invalidateAll();
	}

	// ── Prefill from a draft (called after voice parse) ────────────────────
	export function prefill(draft: TransactionDraft) {
		if (draft.amount_paise !== null) amountRaw = formatAmountInput((draft.amount_paise / 100).toString());
		if (draft.category_id) categoryId = draft.category_id;
		if (draft.description) description = draft.description;
		if (draft.note) {
			note = draft.note;
			showNote = true;
		}
		if (draft.occurred_at) occurredAt = draft.occurred_at.slice(0, 10);
	}

	// ── Voice capture ──────────────────────────────────────────────────────
	let voiceAbort: AbortController | null = null;

	// Tapping the mic while listening stops capture and uses whatever was heard.
	function stopVoice() {
		voiceAbort?.abort();
	}

	async function handleVoice() {
		// If already listening, the button acts as a stop control.
		if (listening) {
			stopVoice();
			return;
		}
		error = null;
		listening = true;
		voiceAbort = new AbortController();

		try {
			// Android/Chrome use the instant, free Web Speech API. Where it's
			// unreliable (iOS Safari exposes the API but it doesn't work), record
			// audio and transcribe server-side instead.
			const capture = shouldUseWebSpeech()
				? await captureOnce({ signal: voiceAbort.signal })
				: await captureViaRecorder({
						signal: voiceAbort.signal,
						onTranscribing: () => (transcribing = true)
					});
			const categoryNames = allCategories.map((c) => c.name);
			const result = parse(capture.transcript, categoryNames);

			// Resolve category_hint → category ID
			let resolvedCategoryId: string | null = null;
			if (result.category_hint) {
				const match = allCategories.find(
					(c) => c.name.toLowerCase() === result.category_hint!.toLowerCase()
				);
				resolvedCategoryId = match?.id ?? null;
			}

			const draft: TransactionDraft = {
				...result.draft,
				category_id: resolvedCategoryId,
				note: ''
			};

			prefill(draft);

			// Store for fire-and-forget logging after submit.
			pendingVoice = {
				raw_transcript: capture.transcript,
				parsed_json: JSON.stringify({ draft: result.draft, category_hint: result.category_hint, confidence: result.confidence })
			};
		} catch (e) {
			const msg = e instanceof Error ? e.message : 'Voice capture failed';
			// A manual stop with nothing captured is silent, not an error.
			if (msg === 'cancelled') {
				// no-op
			} else {
				error =
					msg === 'not-allowed'
						? 'Microphone access denied. Allow it in your browser settings.'
						: msg === 'No speech detected'
							? 'No speech detected. Try again.'
							: 'Voice capture failed. Type instead.';
			}
		} finally {
			listening = false;
			transcribing = false;
			voiceAbort = null;
		}
	}

	// ── Submit ─────────────────────────────────────────────────────────────
	async function handleSubmit(e: Event) {
		e.preventDefault();
		if (amountPaise === null || amountPaise <= 0) {
			error = 'Enter a valid amount';
			return;
		}
		// Family guard: if another member just logged the same amount, ask before
		// adding a second copy. New entries only; once acknowledged, don't re-ask.
		if (isShared && !editingTx && !dupAcknowledged) {
			const dup = await checkDuplicate(amountPaise);
			if (dup) {
				duplicate = dup;
				return;
			}
		}
		await proceed();
	}

	async function checkDuplicate(paise: number) {
		try {
			const res = await fetch('/api/transactions/duplicate-check', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ amount_paise: paise })
			});
			if (!res.ok) return null;
			const body = (await res.json()) as { duplicate: typeof duplicate };
			return body.duplicate ?? null;
		} catch {
			return null; // never block a save on the guard failing
		}
	}

	function addAnyway() {
		duplicate = null;
		dupAcknowledged = true;
		void proceed();
	}

	function dismissDuplicate() {
		duplicate = null;
	}

	async function proceed() {
		// Default category follows the chosen kind: Uncategorized for spending,
		// Income for income. The category's kind sets the sign server-side.
		const fallbackName = entryKind === 'income' ? 'Income' : 'Uncategorized';
		const resolvedCategory =
			categoryId || allCategories.find((c) => c.is_system && c.name === fallbackName)?.id || '';

		submitting = true;
		error = null;

		const finalDraft: Required<TransactionDraft> = {
			amount_paise: amountPaise,
			category_id: resolvedCategory,
			description,
			note,
			occurred_at: parseFlexDate(occurredAt)
		};

		try {
			await onsubmit(finalDraft);
			// Only explicit picks count as "recent": auto-fallbacks would pollute
			// the ordering with Uncategorized.
			if (categoryId) recordRecent(categoryId);

			// Fire-and-forget: log voice sample if this was a voice entry.
			if (pendingVoice) {
				const { raw_transcript, parsed_json } = pendingVoice;
				const final_json = JSON.stringify(finalDraft);
				// Detect correction: compare description or category changed from parse
				const parsedDraft = (JSON.parse(parsed_json) as { draft: TransactionDraft }).draft;
				const was_corrected =
					finalDraft.description !== parsedDraft.description ||
					finalDraft.category_id !== parsedDraft.category_id ||
					finalDraft.amount_paise !== parsedDraft.amount_paise;

				void fetch('/api/voice-samples', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ raw_transcript, parsed_json, final_json, was_corrected })
				});

				pendingVoice = null;
			}

			// A short, calm confirmation beat, then a smooth close (the open=false
			// effect resets the form). Avoids the jarring instant disappear.
			submitting = false;
			saved = true;
			await new Promise((r) => setTimeout(r, reduce ? 0 : 550));
			onclose();
		} catch (e) {
			// The server's own plain message (for example, a date before the fresh start) beats a generic one.
			error = e instanceof Error && e.name === 'UserMessage' ? e.message : 'Could not save. Try again.';
			submitting = false;
		}
	}

	function reset() {
		entryKind = 'expense';
		amountRaw = '';
		categoryId = '';
		categoryManuallySet = false;
		description = '';
		note = '';
		showNote = false;
		occurredAt = nowIso().slice(0, 10);
		error = null;
		pendingVoice = null;
		duplicate = null;
		dupAcknowledged = false;
		saved = false;
		showAllCats = false;
		showNewCategory = false;
		newCatName = '';
		confirmStop = false;
	}

	// ── Auto-categorize typed description (new entries only) ─────────────────
	$effect(() => {
		if (editingTx || categoryManuallySet || !description) return;
		const hint = matchCategory(description);
		if (!hint) return;
		const match = pickableCategories.find((c) => c.name.toLowerCase() === hint.toLowerCase());
		if (match && match.id !== categoryId) categoryId = match.id;
	});

	// ── Prefill from editingTx when the sheet opens for an edit ─────────────
	$effect(() => {
		if (!open) { reset(); return; }
		if (!editingTx) return;
		entryKind = editingTx.amount_paise >= 0 ? 'income' : 'expense';
		amountRaw = formatAmountInput((Math.abs(editingTx.amount_paise) / 100).toString());
		categoryId = editingTx.category_id;
		categoryManuallySet = true;
		description = editingTx.description;
		note = editingTx.note ?? '';
		showNote = true; // editing always reveals the note field so it can be added or changed
		occurredAt = editingTx.occurred_at.slice(0, 10);
	});
</script>

{#if open}
	<!-- Backdrop -->
	<div
		class="backdrop"
		role="button"
		tabindex="-1"
		aria-label="Close"
		onclick={onclose}
		onkeydown={(e) => e.key === 'Escape' && onclose()}
		transition:fade={{ duration: reduce ? 0 : 150 }}
	></div>

	<!-- Sheet -->
	<div
		class="sheet"
		role="dialog"
		aria-modal="true"
		aria-label="Add entry"
		use:focusTrap
		use:lockScroll
		use:keyboardAware
		transition:fly={{ y: 40, duration: reduce ? 0 : 240 }}
	>
		<div class="sheet-header">
			<span class="sheet-title">{editingTx ? 'Edit' : 'Add'} {entryKind === 'income' ? 'income' : 'expense'}</span>
			<button class="icon-btn" onclick={onclose} aria-label="Close">
				<X size={20} />
			</button>
		</div>

		<form class="sheet-form" onsubmit={handleSubmit} novalidate>
			<div class="sheet-body">
				{#if repeatSource}
					<div class="repeat-note" role="group" aria-label="Repeats automatically">
						{#if confirmStop}
							<p class="repeat-text">Stop future entries? This one and past ones stay.</p>
							<div class="repeat-actions">
								<button type="button" class="repeat-keep" onclick={() => (confirmStop = false)} disabled={stopping}>
									Keep it
								</button>
								<button type="button" class="repeat-stop" onclick={stopRepeating} disabled={stopping}>
									{#if stopping}<Spinner size={16} label="Stopping" />{:else}Stop repeating{/if}
								</button>
							</div>
						{:else}
							<p class="repeat-text">
								<Repeat size={16} aria-hidden="true" />
								Repeats automatically.
							</p>
							<button type="button" class="repeat-link" onclick={() => (confirmStop = true)}>
								Stop repeating
							</button>
						{/if}
					</div>
				{/if}

				<!-- Expense or income: drives the category list and the sign. -->
				<div class="kind-toggle" role="radiogroup" aria-label="Expense or income">
					<button
						type="button"
						class="kind-option"
						class:active={entryKind === 'expense'}
						aria-pressed={entryKind === 'expense'}
						onclick={() => setKind('expense')}
					>
						Expense
					</button>
					<button
						type="button"
						class="kind-option"
						class:active={entryKind === 'income'}
						aria-pressed={entryKind === 'income'}
						onclick={() => setKind('income')}
					>
						Income
					</button>
				</div>

				<!-- Amount: first and largest -->
				<div class="field field--hero">
					<label for="amount" class="sr-only">Amount in rupees</label>
					<div class="amount-row">
						<span class="currency-symbol" aria-hidden="true">₹</span>
						<input
							id="amount"
							type="text"
							inputmode="decimal"
							enterkeyhint="done"
							placeholder="0"
							value={amountRaw}
							oninput={(e) => (amountRaw = formatAmountField(e.currentTarget))}
							onkeydown={onAmountKeydown}
							class="amount-input money"
							autocomplete="off"
							required
						/>
						{#if voiceSupported && !listening && !editingTx}
							<button
								type="button"
								class="icon-btn voice-btn"
								onclick={handleVoice}
								aria-label="Add by voice"
								disabled={submitting}
							>
								<Mic size={20} />
							</button>
						{/if}
					</div>
					{#if listening}
						<div class="listening" role="status" aria-live="assertive">
							<span class="listening-wave" aria-hidden="true">
								<span></span><span></span><span></span>
							</span>
							<span class="listening-text"
								>{transcribing ? 'Transcribing…' : 'Listening… speak now'}</span
							>
						</div>
						{#if !transcribing}
							<button type="button" class="stop-btn" onclick={stopVoice} aria-label="Stop recording">
								<Square size={16} fill="currentColor" />
								Stop
							</button>
						{/if}
					{:else if amountPaise && amountPaise > 0}
						<p class="amount-formatted" aria-live="polite">
							{formatPaise(amountPaise)}{#if amountInWordsIndian(amountPaise)} · {amountInWordsIndian(amountPaise)}{/if}
						</p>
					{/if}
				</div>

				<!-- Category: one tap, recently used first, no keyboard. Kind sets the sign. -->
				<fieldset class="field cat-field">
					<legend>Category <span class="optional">· optional, sort it later</span></legend>
					<div class="chips">
						{#each visibleCats as c (c.id)}
							<button
								type="button"
								class="chip"
								class:chip--picked={categoryId === c.id}
								aria-pressed={categoryId === c.id}
								onclick={() => pickCategory(c.id)}
							>
								{#if categoryId === c.id}
									<Check size={14} aria-hidden="true" />
								{:else}
									<span class="chip-dot" style:background={c.color} aria-hidden="true"></span>
								{/if}
								<span class="chip-label">{c.name}</span>
							</button>
						{/each}
						{#if hiddenCatCount > 0}
							<button type="button" class="chip chip--quiet" onclick={() => (showAllCats = true)}>
								{hiddenCatCount} more
							</button>
						{/if}
						{#if !showNewCategory}
							<button type="button" class="chip chip--quiet" onclick={startNewCategory}>
								<Plus size={14} aria-hidden="true" /> New
							</button>
						{/if}
					</div>
					{#if showNewCategory}
						<div class="new-cat-row">
							<input
								type="text"
								class="new-cat-input"
								placeholder="New category name"
								aria-label="New category name"
								enterkeyhint="done"
								bind:value={newCatName}
								onkeydown={onNewCatKeydown}
								use:focusOnMount
								maxlength="50"
							/>
							<button
								type="button"
								class="new-cat-add"
								onclick={createCategoryInline}
								disabled={creatingCat || !newCatName.trim()}
							>
								{#if creatingCat}<Spinner size={14} label="Creating" />{:else}Add{/if}
							</button>
							<button type="button" class="new-cat-cancel" onclick={cancelNewCategory}>Cancel</button>
						</div>
					{/if}
				</fieldset>

				<!-- Description -->
				<div class="field">
					<label for="description">Description</label>
					<input
						id="description"
						type="text"
						placeholder="What was this for?"
						bind:value={description}
						autocomplete="off"
					/>
				</div>

				<!-- Note: optional, revealed on demand to keep capture fast. -->
				{#if showNote}
					<div class="field">
						<label for="note">Note</label>
						<textarea
							id="note"
							placeholder="Any extra context"
							bind:value={note}
							rows="2"
							maxlength="500"
						></textarea>
					</div>
				{:else}
					<button type="button" class="add-note-btn" onclick={() => (showNote = true)}>
						+ Add a note
					</button>
				{/if}

				<!-- Date -->
				<div class="field">
					<label for="date">Date</label>
					<input id="date" type="date" min={minDate ?? undefined} bind:value={occurredAt} />
				</div>
			</div>

			<!-- Pinned footer: Save stays reachable above the keyboard, no scrolling. -->
			<div class="sheet-footer">
				{#if error}
					<p class="error" role="alert">{error}</p>
				{/if}

				{#if duplicate}
					<div class="dup-warning" role="alert">
						<p class="dup-text">
							{duplicate.name} already added {duplicate.description || 'a charge'} for
							{formatPaise(duplicate.amount_paise)} at {formatIstTime(duplicate.entered_at)}.
							Add it again?
						</p>
						<div class="dup-actions">
							<button type="button" class="dup-cancel" onclick={dismissDuplicate} disabled={submitting}>
								Not now
							</button>
							<button type="button" class="dup-add" onclick={addAnyway} disabled={submitting}>
								{#if submitting}<Spinner size={18} label="Saving" />{:else}Add anyway{/if}
							</button>
						</div>
					</div>
				{:else}
					<button type="submit" class="submit-btn" class:submit-btn--saved={saved} disabled={submitting || saved || !amountPaise}>
						{#if saved}
							<Check size={18} aria-hidden="true" /> Saved
						{:else if submitting}
							<Spinner size={18} label="Saving" />
						{:else}
							{editingTx ? 'Save changes' : 'Save'}
						{/if}
					</button>
				{/if}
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

	/* Sits on top of the keyboard (--kb-inset) and shrinks to the visible area
	   (--vv-height), both set by keyboardAware. Header and footer stay put; only
	   the body scrolls, so Save is always one tap away. */
	.sheet {
		position: fixed;
		bottom: var(--kb-inset, 0px);
		left: 0;
		right: 0;
		display: flex;
		flex-direction: column;
		background: var(--color-surface);
		border-radius: var(--radius-lg) var(--radius-lg) 0 0;
		z-index: calc(var(--z-sheet) + 1);
		max-height: min(90dvh, calc(var(--vv-height, 100dvh) - var(--space-4)));
		overflow: hidden;
	}

	.sheet-form {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-height: 0;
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

	.sheet-body {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
		padding: var(--space-6);
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		-webkit-overflow-scrolling: touch;
	}

	/* Breathing room when a field scrolls into view above the keyboard. */
	.sheet-body input,
	.sheet-body textarea {
		scroll-margin-block: var(--space-6);
	}

	.sheet-footer {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-3) var(--space-6) max(var(--space-3), env(safe-area-inset-bottom, 0px));
		border-top: 1px solid var(--color-border);
		background: var(--color-surface);
	}

	/* The keyboard covers the home indicator, so its safe area is dead space. */
	.sheet:global([data-keyboard]) .sheet-footer {
		padding-bottom: var(--space-3);
	}

	/* Recurring entry: calm notice with the stop action, not an alarm. */
	.repeat-note {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2) var(--space-3);
		padding: var(--space-2) var(--space-2) var(--space-2) var(--space-4);
		background: var(--color-surface-subtle);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.repeat-text {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		font-size: 0.875rem;
		color: var(--color-text);
	}

	.repeat-link {
		background: none;
		border: none;
		padding: 0 var(--space-2);
		color: var(--color-clay);
		font-family: inherit;
		font-size: 0.875rem;
		font-weight: 600;
		cursor: pointer;
	}

	.repeat-actions {
		display: flex;
		gap: var(--space-2);
		width: 100%;
		padding-right: var(--space-2);
		padding-bottom: var(--space-2);
	}

	.repeat-keep,
	.repeat-stop {
		flex: 1;
		display: flex;
		align-items: center;
		justify-content: center;
		height: var(--tap-target);
		border-radius: var(--radius-md);
		font-family: inherit;
		font-size: 0.9375rem;
		font-weight: 600;
		cursor: pointer;
	}

	.repeat-keep {
		background: transparent;
		border: 1px solid var(--color-border);
		color: var(--color-text-muted);
	}

	/* Clay, not gold: Save stays the sheet's one primary action. */
	.repeat-stop {
		background: transparent;
		border: 1px solid var(--color-clay);
		color: var(--color-clay);
	}

	.repeat-keep:disabled,
	.repeat-stop:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	/* Category chips: tap to pick, wrap to as many rows as needed. */
	.cat-field {
		border: none;
		margin: 0;
		padding: 0;
		min-width: 0;
	}

	.cat-field legend {
		padding: 0;
		margin-bottom: var(--space-2);
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-text-muted);
	}

	.cat-field .optional {
		font-weight: 400;
	}

	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}

	.chip {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		min-height: var(--tap-target);
		max-width: 100%;
		padding: 0 var(--space-4);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-full);
		background: var(--color-surface);
		color: var(--color-text);
		font-family: inherit;
		font-size: 0.9375rem;
		cursor: pointer;
		transition:
			border-color var(--duration-fast) var(--ease-out),
			background var(--duration-fast) var(--ease-out);
	}

	.chip-label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.chip-dot {
		flex: none;
		width: 10px;
		height: 10px;
		border-radius: var(--radius-full);
	}

	/* Picked: gold ring, tint, a check mark and bolder text. Never colour alone. */
	.chip--picked {
		border-color: var(--color-gold);
		background: color-mix(in srgb, var(--color-gold) 14%, transparent);
		font-weight: 600;
	}

	.chip--quiet {
		border-style: dashed;
		color: var(--color-text-muted);
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}

	.field label {
		font-size: 0.875rem;
		font-weight: 500;
		color: var(--color-text-muted);
	}

	.field--hero label { display: none; }

	.field textarea {
		font-family: inherit;
		font-size: 1rem;
		padding: var(--space-2) var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface);
		color: var(--color-text);
		resize: vertical;
	}

	.field textarea:focus {
		outline: none;
		border-color: var(--color-gold);
	}

	/* Expense/Income segmented toggle */
	.kind-toggle {
		display: flex;
		gap: var(--space-2);
	}

	.kind-option {
		flex: 1;
		height: 40px;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--color-text-muted);
		font-size: 0.9375rem;
		font-weight: 500;
		cursor: pointer;
		transition:
			border-color var(--duration-fast) var(--ease-out),
			color var(--duration-fast) var(--ease-out);
	}

	.kind-option.active {
		border-color: var(--color-text);
		color: var(--color-text);
		font-weight: 600;
		background: var(--color-surface-subtle);
	}

	.add-note-btn {
		align-self: flex-start;
		background: none;
		border: none;
		padding: 0;
		color: var(--color-text-muted);
		font-size: 0.875rem;
		cursor: pointer;
		text-decoration: underline;
		text-underline-offset: 3px;
	}

	.amount-row {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}

	.currency-symbol {
		font-family: var(--font-display);
		font-size: 2rem;
		color: var(--color-text-muted);
		line-height: 1;
	}

	.amount-input {
		font-family: var(--font-display);
		font-size: 2.5rem;
		font-weight: 700;
		border: none;
		border-bottom: 2px solid var(--color-border);
		border-radius: 0;
		background: transparent;
		padding: var(--space-1) 0;
		flex: 1;
		color: var(--color-gold);
	}

	.amount-input:focus {
		outline: none;
		border-bottom-color: var(--color-gold);
	}

	.amount-formatted {
		font-size: 0.875rem;
		color: var(--color-text-muted);
		margin-top: var(--space-1);
		font-variant-numeric: tabular-nums lining-nums;
	}

	/* Explicit "we're listening" state: an equaliser cue + a clear prompt. */
	.listening {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin-top: var(--space-3);
		color: var(--color-text);
		font-size: 0.9375rem;
		font-weight: 600;
	}

	.listening-wave {
		display: inline-flex;
		align-items: flex-end;
		gap: 3px;
		height: 16px;
	}

	.listening-wave span {
		width: 3px;
		height: 6px;
		background: var(--color-gold);
		border-radius: var(--radius-full);
		animation: listening-bounce 1s ease-in-out infinite;
	}

	.listening-wave span:nth-child(2) { animation-delay: 0.15s; }
	.listening-wave span:nth-child(3) { animation-delay: 0.3s; }

	@keyframes listening-bounce {
		0%, 100% { height: 6px; }
		50%      { height: 16px; }
	}

	@media (prefers-reduced-motion: reduce) {
		.listening-wave span { animation: none; height: 12px; }
	}

	.stop-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: var(--space-2);
		width: 100%;
		height: 48px;
		margin-top: var(--space-2);
		background: var(--color-clay);
		color: #fff;
		font-size: 0.9375rem;
		font-weight: 600;
		border: none;
		border-radius: var(--radius-md);
		cursor: pointer;
	}

	.icon-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		width: var(--tap-target);
		height: var(--tap-target);
		min-width: var(--tap-target);
		border: none;
		background: transparent;
		color: var(--color-text-muted);
		border-radius: var(--radius-full);
		cursor: pointer;
		transition: color var(--duration-fast) var(--ease-out);
	}

	.icon-btn:hover { color: var(--color-text); }

	.submit-btn {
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
		transition: opacity var(--duration-fast) var(--ease-out);
	}

	.submit-btn:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}

	/* Success beat: a calm teal confirm, not dimmed like a disabled button. */
	.submit-btn--saved {
		background: var(--color-positive);
		color: #fff;
	}

	.submit-btn--saved:disabled {
		opacity: 1;
		cursor: default;
	}

	.error {
		color: var(--color-clay);
		font-size: 0.875rem;
	}

	/* Family duplicate-charge prompt: calm gold notice, not an alarm. */
	.dup-warning {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		padding: var(--space-4);
		background: color-mix(in srgb, var(--color-gold) 8%, transparent);
		border: 1px solid color-mix(in srgb, var(--color-gold) 30%, transparent);
		border-radius: var(--radius-md);
	}

	.dup-text {
		font-size: 0.9375rem;
		line-height: 1.5;
		color: var(--color-text);
	}

	.dup-actions {
		display: flex;
		gap: var(--space-3);
	}

	.dup-cancel {
		flex: 1;
		height: 48px;
		background: transparent;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		color: var(--color-text-muted);
		font-weight: 500;
		cursor: pointer;
		font-family: inherit;
	}

	.dup-add {
		flex: 1;
		display: flex;
		align-items: center;
		justify-content: center;
		height: 48px;
		background: var(--color-gold);
		color: var(--color-ink);
		font-weight: 700;
		border: none;
		border-radius: var(--radius-md);
		cursor: pointer;
		font-family: inherit;
	}

	.dup-cancel:disabled,
	.dup-add:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.sr-only {
		position: absolute;
		width: 1px; height: 1px;
		padding: 0; margin: -1px;
		overflow: hidden;
		clip: rect(0,0,0,0);
		white-space: nowrap;
		border: 0;
	}

	.new-cat-row {
		display: flex;
		gap: var(--space-2);
		margin-top: var(--space-2);
	}

	.new-cat-input {
		flex: 1;
		min-width: 0;
		height: 44px;
		padding: 0 var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		background: var(--color-surface);
		font-size: 1rem;
		color: var(--color-text);
	}

	.new-cat-input:focus {
		outline: none;
		border-color: var(--color-gold);
	}

	/* Secondary, not gold: Save stays the one primary action in the sheet. */
	.new-cat-add {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		height: 44px;
		min-width: 56px;
		padding: 0 var(--space-4);
		background: var(--color-surface-subtle);
		color: var(--color-text);
		font-weight: 600;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		cursor: pointer;
		font-family: inherit;
	}

	.new-cat-add:disabled {
		opacity: 0.5;
		cursor: not-allowed;
	}

	.new-cat-cancel {
		flex: none;
		height: 44px;
		padding: 0 var(--space-3);
		background: none;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		color: var(--color-text-muted);
		cursor: pointer;
		font-family: inherit;
	}

</style>
