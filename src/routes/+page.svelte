<script lang="ts">
	import { Plus, Trash2, Anchor, ChevronRight, ChevronDown, Repeat } from 'lucide-svelte';
	import { invalidateAll, goto, replaceState } from '$app/navigation';
	import { onMount } from 'svelte';
	import AddTransactionSheet from '$lib/components/AddTransactionSheet.svelte';
	import EmptyState from '$lib/components/EmptyState.svelte';
	import HelpTip from '$lib/components/HelpTip.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import { cycleLabel, formatShortDay } from '$lib/time/ist';
	import SettleSheet from '$lib/components/SettleSheet.svelte';
import OnboardingTour from '$lib/components/OnboardingTour.svelte';
	import { formatPaise, formatPaiseLedger, parseToPaise, formatAmountField } from '$lib/utils/money';
	import { formatDisplayDate, formatIstTime } from '$lib/utils/date';
	import { enqueueTransaction } from '$lib/utils/offline-queue';
	import { toast } from '$lib/stores/toast';
	import type { PageData } from './$types';
	import type { TransactionDraft, Transaction, ReconciliationPeriod, RunwaySummary } from '$lib/types';

	function formatRunwayDays(n: number): string {
		if (n >= 365) return '1yr+';
		if (n >= 180) return '6mo+';
		if (n >= 90) return '3mo+';
		return `${n}`;
	}

	// One number, not a range. Testers read "22 to 44 days" as "you don't know";
	// the blended estimate commits, and sharpens as history accumulates.
	function runwayLabel(r: RunwaySummary): string {
		if (r.days_est === null) return '';
		return `~${formatRunwayDays(r.days_est)} days`;
	}

	function runwayExtra(r: RunwaySummary): number | null {
		if (r.days_est === null || r.days_committed === null) return null;
		// Committed pace comes only from logged spending in committed categories. When bills are
		// not logged it reads near zero and promises months. Show the line only for a claim a
		// person can believe: at most 90 extra days, and a real gain over today's estimate.
		if (r.days_committed >= 90) return null;
		const extra = r.days_committed - r.days_est;
		return extra > 1 ? extra : null;
	}

	let { data }: { data: PageData } = $props();

	function greeting(): string {
		const name = data.currentUserId
			? (data.memberNames[data.currentUserId] ?? data.memberEmails[data.currentUserId]?.split('@')[0] ?? '')
			: '';
		const firstName = name.split(' ')[0];
		const h = new Date().getHours();
		if (h >= 5 && h < 12) return `Good morning${firstName ? ', ' + firstName : ''}.`;
		if (h >= 12 && h < 17) return `Good afternoon${firstName ? ', ' + firstName : ''}.`;
		if (h >= 17 && h < 21) return `Good evening${firstName ? ', ' + firstName : ''}.`;
		return `Hey${firstName ? ' ' + firstName : ''}.`;
	}

	let greetingVisible = $state(false);
	let greetingExiting = $state(false);

	onMount(() => {
		if (!sessionStorage.getItem('keel_greeted')) {
			sessionStorage.setItem('keel_greeted', '1');
			greetingVisible = true;
			setTimeout(() => { greetingExiting = true; }, 800);
			setTimeout(() => { greetingVisible = false; greetingExiting = false; }, 1500);
		}
	});

	// Fresh start landing: the toast with an Undo link, then drop ?fresh from the URL so a reload stays quiet.
	let toastShown = false;
	$effect(() => {
		const f = data.freshToast;
		if (!f || toastShown) return;
		toastShown = true;
		toast.show({
			message: f.message,
			actionLabel: 'Undo',
			onAction: () => void goto(`/settings/past-cycles/${f.id}`),
			duration: 10_000
		});
		queueMicrotask(() => {
			try {
				replaceState('/', {});
			} catch {
				// Router not ready yet; the param stays, harmless.
			}
		});
	});

	let dismissingWelcome = $state(false);
	async function pickUpWhereILeftOff() {
		dismissingWelcome = true;
		await fetch('/api/settings', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ welcome_back_dismissed: true })
		}).catch(() => null);
		dismissingWelcome = false;
		await invalidateAll();
	}

	let sheetOpen = $state(false);
	let essentialsOpen = $state(false);
	let editingTx = $state<Transaction | null>(null);
	// Starting-balance nudge (for users who skipped first-run setup).
	let balanceNudge = $state('');
	let savingBalance = $state(false);
	// Entries hidden during the undo window, before their delete commits.
	let hiddenIds = $state<string[]>([]);
	// Show attribution and time only when the household has more than one member.
	let isShared = $derived(Object.keys(data.memberEmails ?? {}).length > 1);

	function periodRange(p: ReconciliationPeriod): string {
		return `${formatDisplayDate(p.period_start)} to ${formatDisplayDate(p.period_end)}`;
	}

	// A plain server message (409 before_fresh_start) goes to the sheet as is.
	async function failWith(res: Response, fallback: string): Promise<never> {
		const body = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
		const err = new Error(res.status === 409 && body?.code === 'before_fresh_start' && body.message ? body.message : fallback);
		if (err.message !== fallback) err.name = 'UserMessage';
		throw err;
	}

	async function handleSubmit(draft: Required<TransactionDraft>): Promise<void> {
		if (editingTx) {
			const res = await fetch(`/api/transactions/${editingTx.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					amount_paise: Math.abs(draft.amount_paise!),
					category_id: draft.category_id,
					description: draft.description,
					note: draft.note,
					occurred_at: draft.occurred_at
				})
			});
			if (!res.ok) return failWith(res, 'Update failed');
			editingTx = null;
			await invalidateAll();
		} else {
			const payload = {
				category_id: draft.category_id || undefined,
				amount_paise: draft.amount_paise,
				description: draft.description,
				note: draft.note,
				occurred_at: draft.occurred_at,
				source: 'tap'
			};
			if (!navigator.onLine) {
				// Queue for later; the OfflineBanner flushes on reconnect.
				await enqueueTransaction(payload);
				return;
			}
			const res = await fetch('/api/transactions', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload)
			});
			if (!res.ok) return failWith(res, 'Save failed');
			await invalidateAll();
		}
	}

	function commitDelete(id: string): void {
		// Soft-delete on the server, then refresh. Runs after the undo window closes.
		fetch(`/api/transactions/${id}`, { method: 'DELETE' })
			.then((res) => (res.ok ? invalidateAll() : undefined))
			.finally(() => {
				hiddenIds = hiddenIds.filter((x) => x !== id);
			});
	}

	async function saveStartingBalance(): Promise<void> {
		const paise = parseToPaise(balanceNudge);
		if (paise === null) return;
		savingBalance = true;
		const res = await fetch('/api/account', {
			method: 'PATCH',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ balance_paise: paise })
		});
		savingBalance = false;
		if (res.ok) {
			balanceNudge = '';
			await invalidateAll();
		}
	}

	function handleDelete(id: string, repeats = false): void {
		// Hide optimistically; commit after the undo window, or restore on undo.
		hiddenIds = [...hiddenIds, id];
		toast.show({
			// Deleting one salary entry does not stop the salary: say so.
			message: repeats ? 'Deleted this one. It still repeats.' : 'Entry deleted',
			actionLabel: 'Undo',
			onAction: () => {
				hiddenIds = hiddenIds.filter((x) => x !== id);
			},
			onExpire: () => commitDelete(id),
			duration: 5000
		});
	}

	// Cache the resolved dashboard data. Rendering from this (instead of awaiting
	// the streamed promises directly) means a background refresh after a delete
	// updates the numbers in place, with no skeleton flash.
	let view = $state<{
		summary: Awaited<PageData['summary']>;
		transactions: Awaited<PageData['transactions']>;
		categories: Awaited<PageData['categories']>;
		runway: Awaited<PageData['runway']>;
		pastPeriods: Awaited<PageData['pastPeriods']>;
		settle: Awaited<PageData['settle']>;
	} | null>(null);
	let loadError = $state(false);

	$effect(() => {
		Promise.all([data.summary, data.transactions, data.categories, data.runway, data.pastPeriods, data.settle])
			.then(([summary, transactions, categories, runway, pastPeriods, settle]) => {
				view = { summary, transactions, categories, runway, pastPeriods, settle };
				loadError = false;
			})
			.catch(() => {
				loadError = true;
			});
	});

	// ── Settle (the Harbour action) opens as a popup from the dashboard ───────
	let settleOpen = $state(false);
	// Funnel event: opened the settle UI. Once per page load, fire-and-forget.
	let settleTracked = $state(false);

	function trackSettleOpen() {
		if (settleTracked) return;
		settleTracked = true;
		fetch('/api/events', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'settle_open' })
		}).catch(() => {});
	}

	function openSettle() {
		settleOpen = true;
		trackSettleOpen();
	}

	let settleView = $derived(view?.settle ?? null);
	let closingOld = $state(false);

	// Catch-up: seal every older open cycle at Keel's count. Always succeeds; entries stay.
	async function closeOldCycles(): Promise<void> {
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

	async function onSettled(): Promise<void> {
		settleOpen = false;
		toast.show({ message: 'Settled. Keel now matches your bank.', duration: 4000 });
		await invalidateAll();
	}

	// ── Ledger grouping: this cycle expanded, older cycles collapsed ─────────
	type Tx = Transaction;
	interface CycleGroup {
		id: string;
		label: string;
		txs: Tx[];
		net: number;
	}

	function groupLedger(
		transactions: Tx[],
		periodStart: string | undefined,
		pastPeriods: Array<{ id: string; period_start: string; period_end: string }>
	): { current: Tx[]; groups: CycleGroup[] } {
		const cpStart = periodStart ?? '';
		const current: Tx[] = [];
		const older: Tx[] = [];
		for (const t of transactions) {
			if (!cpStart || t.occurred_at.slice(0, 10) >= cpStart) current.push(t);
			else older.push(t);
		}
		const groups: Array<CycleGroup & { start: string; end: string }> = pastPeriods.map((p) => ({
			id: p.id,
			label: `${formatDisplayDate(p.period_start)} to ${formatDisplayDate(p.period_end)}`,
			start: p.period_start,
			end: p.period_end,
			txs: [],
			net: 0
		}));
		// Entries with no matching settled cycle (older history, cadence changes)
		// still group by calendar month, never into one bottomless "Earlier" pile.
		const monthGroups = new Map<string, CycleGroup & { start: string; end: string }>();
		for (const t of older) {
			const d = t.occurred_at.slice(0, 10);
			let g: (CycleGroup & { start: string; end: string }) | undefined = groups.find(
				(p) => d >= p.start && d <= p.end
			);
			if (!g) {
				const ym = d.slice(0, 7);
				g = monthGroups.get(ym);
				if (!g) {
					const label = new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-IN', {
						month: 'long',
						year: 'numeric'
					});
					g = { id: `month-${ym}`, label, start: `${ym}-01`, end: '', txs: [], net: 0 };
					monthGroups.set(ym, g);
				}
			}
			g.txs.push(t);
			g.net += t.amount_paise;
		}
		const all = [...groups.filter((g) => g.txs.length > 0), ...monthGroups.values()];
		all.sort((a, b) => (a.start < b.start ? 1 : -1));
		return { current, groups: all };
	}
</script>

<svelte:head>
	<title>Dashboard - Keel</title>
</svelte:head>

{#if view}
	{@const summary = view.summary}
	{@const transactions = view.transactions}
	{@const categories = view.categories}
	{@const runway = view.runway}
	{@const catById = new Map(categories.map((c) => [c.id, c]))}
	{@const reservedEssentials = categories
		.filter((c) => c.bucket === 'committed' && c.daily_reserve_paise > 0)
		.sort((a, b) => b.daily_reserve_paise - a.daily_reserve_paise)}
	{@const visibleTransactions = transactions.filter((t) => !hiddenIds.includes(t.id))}
	{@const grouped = groupLedger(visibleTransactions, summary?.current_period?.period_start, view.pastPeriods)}
		{@const showBalanceNudge = !!summary && summary.balance_paise === 0 && transactions.length === 0 && summary.harbour_visits === 0}

	<div class="dashboard">
		<!-- Hero: what is actually safe to spend, after obligations and essentials -->
		<section class="hero" aria-label="Safe to spend">
			<p class="hero-label">Safe to spend</p>
			<p
				class="money-hero"
				class:over-committed={(summary?.safe_to_spend_paise ?? 0) < 0}
				aria-live="polite"
				aria-atomic="true"
			>
				{formatPaise(summary?.safe_to_spend_paise ?? 0)}
			</p>
			<p class="hero-sub">
				{#if summary}
					{#if summary.safe_to_spend_paise < 0}
						Over by {formatPaise(Math.abs(summary.safe_to_spend_paise))} until {formatDisplayDate(summary.current_period.period_end)}.
					{:else}
						Yours to spend until {formatDisplayDate(summary.current_period.period_end)}, after bills and essentials.
					{/if}
				{/if}
			</p>
		</section>

		<!-- Starting-balance nudge: only when nothing is set yet (skipped setup). -->
		{#if showBalanceNudge}
			<section class="balance-nudge" aria-label="Set your starting balance">
				<p class="bn-title">Set your starting balance</p>
				<p class="bn-sub">Tell Keel what's in your account so "safe to spend" is real.</p>
				<div class="bn-row">
					<span class="bn-currency" aria-hidden="true">₹</span>
					<label for="bn-input" class="sr-only">Starting balance in rupees</label>
					<input
						id="bn-input"
						type="text"
						inputmode="decimal"
						placeholder="0"
						value={balanceNudge}
						oninput={(e) => (balanceNudge = formatAmountField(e.currentTarget))}
						class="bn-input money"
						autocomplete="off"
					/>
					<button class="bn-set" onclick={saveStartingBalance} disabled={savingBalance || !parseToPaise(balanceNudge)}>
						{savingBalance ? 'Saving…' : 'Set'}
					</button>
				</div>
			</section>
		{/if}

		<!-- The breakdown: how safe-to-spend is derived. Calm, never scolding. -->
		{#if summary && (summary.effective_budget_paise > 0 || summary.locked_obligations_paise > 0 || summary.locked_reserve_paise > 0)}
			<section class="breakdown" aria-label="How safe to spend is calculated">
				<div class="breakdown-row">
					<span class="breakdown-label">
						{summary.cycle_budget_paise > 0 ? 'Budget this cycle' : 'Income this cycle'}
					</span>
					<span class="money breakdown-amount">{formatPaiseLedger(summary.effective_budget_paise)}</span>
				</div>
				{#if Math.abs(summary.period_expense_paise) > 0}
					<div class="breakdown-row">
						<span class="breakdown-label">Spent so far</span>
						<span class="money breakdown-amount muted">−{formatPaiseLedger(Math.abs(summary.period_expense_paise))}</span>
					</div>
				{/if}
				{#if summary.locked_obligations_paise > 0}
					<a class="breakdown-row breakdown-row--link" href="/obligations">
						<span class="breakdown-label">Bills still due</span>
						<span class="money breakdown-amount muted"
							>−{formatPaiseLedger(summary.locked_obligations_paise)}</span
						>
					</a>
				{/if}
				{#if summary.locked_reserve_paise > 0}
					<div class="breakdown-row">
						<button
							class="breakdown-label breakdown-toggle"
							class:open={essentialsOpen}
							onclick={() => (essentialsOpen = !essentialsOpen)}
							aria-expanded={essentialsOpen}
							aria-controls="essentials-list"
							disabled={reservedEssentials.length === 0}
						>
							<span class="toggle-head">
								Reserved for essentials
								{#if reservedEssentials.length > 0}
									<span class="toggle-chevron" aria-hidden="true">
										{#if essentialsOpen}<ChevronDown size={14} />{:else}<ChevronRight size={14} />{/if}
									</span>
								{/if}
							</span>
							<span class="breakdown-note">
								{formatPaise(summary.daily_reserve_paise)}/day for
								{summary.days_remaining}
								{summary.days_remaining === 1 ? 'day' : 'days'} left this cycle
							</span>
						</button>
						<span class="money breakdown-amount muted"
							>−{formatPaiseLedger(summary.locked_reserve_paise)}</span
						>
					</div>
					{#if essentialsOpen && reservedEssentials.length > 0}
						<ul class="essentials-list" id="essentials-list">
							{#each reservedEssentials as ess (ess.id)}
								<li class="essential-row">
									<span class="essential-name">{ess.name}</span>
									<span class="money essential-amount"
										>{formatPaise(ess.daily_reserve_paise)}/day</span
									>
								</li>
							{/each}
						</ul>
					{/if}
				{/if}
				<div class="breakdown-row breakdown-total">
					<span class="breakdown-label">Safe to spend</span>
					<span class="money breakdown-amount total-amount"
						>{formatPaiseLedger(summary.safe_to_spend_paise)}</span
					>
				</div>
			</section>
		{/if}

		<!-- Runway: balance ÷ trailing burn, forward-looking safety signal (not guilt). -->
		{#if runway?.has_data && runway.days_est !== null}
			{@const label = runwayLabel(runway!)}
			{@const extra = runwayExtra(runway!)}
			<section class="runway-card" aria-label="Runway estimate">
				<p class="runway-label">How long your money lasts</p>
				<p class="runway-days">{label}</p>
				<p class="runway-basis">
					at your recent pace{runway!.window_days < 14 ? ' · early estimate, sharpens as you log' : ''}
				</p>
				{#if extra !== null}
					<p class="runway-extra">Cut back on extras and this lasts {formatRunwayDays(extra)} days longer</p>
				{/if}
			</section>
		{/if}

		<!-- Settle: the Harbour action, right on the dashboard. Open loop, no guilt. -->
		{#if transactions.length > 0 && summary}
			{#if data.welcomeBack}
				<!-- Away for a month or more: one card, replaces the catch-up card below. -->
				<section class="welcome-card" aria-label="Welcome back">
					<p class="welcome-title">Welcome back.</p>
					<p class="welcome-sub">Pick up where you left off, or start fresh?</p>
					<div class="welcome-actions">
						<a class="welcome-primary" href="/settings/fresh-start">Start fresh</a>
						<button class="welcome-secondary" onclick={pickUpWhereILeftOff} disabled={dismissingWelcome}>
							Pick up where I left off
						</button>
					</div>
				</section>
			{:else if settleView}
				{#if settleView.state === 'catch_up'}
					<!-- Old cycles still open: one tap closes them at Keel's count. Entries stay. -->
					<section class="welcome-card" aria-label="Close old cycles">
						<p class="welcome-title">{settleView.older_open} {settleView.older_open === 1 ? 'cycle' : 'cycles'} still open</p>
						<p class="welcome-sub">Close them in one tap. Every entry stays.</p>
						<div class="welcome-actions">
							<button class="welcome-primary" onclick={closeOldCycles} disabled={closingOld}>
								{#if closingOld}
									<Spinner size={16} label="Closing" />
								{:else}
									Close old cycles
								{/if}
							</button>
							{#if settleView.target}
								<button class="welcome-secondary" onclick={openSettle}>
									Settle {cycleLabel(settleView.target.period_start, settleView.target.period_end)} instead
								</button>
							{/if}
						</div>
					</section>
				{:else if settleView.target}
					<section class="settle-card" class:settle-card--quiet={settleView.state === 'open'} aria-label="Settle this cycle">
						<button class="settle-head" onclick={openSettle} aria-haspopup="dialog">
							<span class="harbour-disc" aria-hidden="true">
								<Anchor size={18} />
							</span>
							<span class="harbour-text">
								{#if settleView.state === 'open'}
									<span class="harbour-title">Next settle {formatShortDay(settleView.next_settle_on)}</span>
									<span class="harbour-sub">Settle early any time</span>
								{:else if settleView.state === 'due'}
									<span class="harbour-title">Settle up · 2 min</span>
									<span class="harbour-sub">Cycle ends {formatShortDay(settleView.target.period_end)}</span>
								{:else if settleView.state === 'overdue'}
									<span class="harbour-title">Settle {cycleLabel(settleView.target.period_start, settleView.target.period_end)} · 2 min</span>
									<span class="harbour-sub">Open until {formatShortDay(settleView.grace_until ?? settleView.target.period_end)}</span>
								{:else}
									<span class="harbour-title">Settled up</span>
									<span class="harbour-sub">Numbers off again? Settle again</span>
								{/if}
							</span>
							<span class="settle-chevron" aria-hidden="true">
								<ChevronRight size={20} />
							</span>
						</button>
					</section>
				{/if}
			{/if}
			{#if data.freshStartEnabled && !data.welcomeBack}
				<a class="fresh-link" href="/settings/fresh-start" data-testid="dashboard-fresh-start">Start fresh</a>
			{/if}
		{/if}

		<!-- Ledger: this cycle expanded, older cycles collapsed into per-cycle bars -->
		{#snippet ledgerRow(tx: Transaction)}
			{@const cat = catById.get(tx.category_id)}
			{@const income = tx.amount_paise >= 0}
			{@const uncategorized = cat?.name === 'Uncategorized' || tx.is_uncategorized_fallback === 1}
			{@const enteredByName = tx.entered_by ? (tx.entered_by === data.currentUserId ? 'You' : (data.memberNames[tx.entered_by] ?? (data.memberEmails[tx.entered_by] ?? '').split('@')[0])) : ''}
			{@const enteredByAvatar = tx.entered_by ? (data.memberAvatars[tx.entered_by] ?? '') : ''}
			<li class="ledger-row">
				<button
					class="row-tap"
					onclick={() => { editingTx = tx; sheetOpen = true; }}
					aria-label="Edit {tx.description || 'entry'}"
				>
					<span class="ledger-main">
						<span class="ledger-desc">{tx.description || cat?.name || 'Expense'}</span>
						<span class="ledger-meta">
							{#if uncategorized}
								<span class="uncat-dot" aria-hidden="true"></span>
							{/if}
							{#if tx.repeats}
								<span class="ledger-repeats" title="Repeats automatically">
									<Repeat size={12} aria-hidden="true" /><span class="sr-only">Repeats automatically</span>
								</span>
							{/if}
							{#if tx.description}
								<span class="ledger-cat">{cat?.name ?? 'Uncategorized'}</span>
								<span class="meta-sep" aria-hidden="true">·</span>
							{/if}
							<span class="ledger-date">{formatDisplayDate(tx.occurred_at)}</span>
							<span class="meta-sep" aria-hidden="true">·</span>
							<span class="ledger-time">{formatIstTime(tx.entered_at)}</span>
						</span>
						{#if tx.note}
							<span class="ledger-note">{tx.note}</span>
						{/if}
						{#if isShared && enteredByName}
							<span class="ledger-by" aria-label="Added by {enteredByName}">
								<span class="by-avatar" aria-hidden="true">
									{#if enteredByAvatar}<img src={enteredByAvatar} alt="" class="by-avatar-img" />{:else}{enteredByName.charAt(0).toUpperCase()}{/if}
								</span>
								<span class="by-name">{enteredByName}</span>
							</span>
						{/if}
					</span>
					<span class="money ledger-amount {income ? 'money--income' : 'money--expense'}">
						{income ? '+' : ''}{formatPaiseLedger(Math.abs(tx.amount_paise))}
					</span>
				</button>
				<button
					class="row-delete"
					onclick={() => handleDelete(tx.id, tx.repeats === 1)}
					aria-label="Delete {tx.description || 'entry'}"
				>
					<Trash2 size={16} aria-hidden="true" />
				</button>
			</li>
		{/snippet}

		<section class="ledger-section">
			<div class="ledger-header">
				<h2 class="section-head">This cycle</h2>
				<HelpTip
					term="Cycle"
					text="Your money month: it runs payday to payday, or weekly or monthly if you chose that in Settings. Keel plans your budget and settles up once per cycle. Past cycles are folded up below."
				/>
				<a href="/transactions" class="see-all-link">See all</a>
			</div>

			{#if visibleTransactions.length === 0}
				<EmptyState heading="No entries yet" body="Add your first expense below." />
			{:else}
				{#if grouped.current.length === 0}
					<p class="cycle-fresh">Fresh cycle, nothing spent yet. Older entries are below.</p>
				{:else}
					<ul class="ledger">
						{#each grouped.current as tx (tx.id)}
							{@render ledgerRow(tx)}
						{/each}
					</ul>
				{/if}

				{#each grouped.groups as g (g.id)}
					<details class="cycle-group">
						<summary class="cycle-summary">
							<span class="cycle-range">{g.label}</span>
							<span class="cycle-meta">
								{g.txs.length} {g.txs.length === 1 ? 'entry' : 'entries'} ·
								<span class="money">{g.net > 0 ? '+' : g.net < 0 ? '−' : ''}{formatPaiseLedger(Math.abs(g.net))}</span>
							</span>
						</summary>
						<ul class="ledger">
							{#each g.txs as tx (tx.id)}
								{@render ledgerRow(tx)}
							{/each}
						</ul>
					</details>
				{/each}
			{/if}
		</section>

		<!-- FAB: add transaction -->
		<button class="fab" onclick={() => (sheetOpen = true)} aria-label="Add expense">
			<Plus size={24} aria-hidden="true" />
		</button>
	</div>

	{#if settleView?.target}
		<SettleSheet
			open={settleOpen}
			target={settleView.target}
			state={settleView.state}
			onclose={() => (settleOpen = false)}
			onsettled={onSettled}
		/>
	{/if}

	<AddTransactionSheet
		open={sheetOpen}
		{categories}
		{editingTx}
		{isShared}
		minDate={data.cycleStartDate}
		onclose={() => { sheetOpen = false; editingTx = null; }}
		onsubmit={handleSubmit}
	/>

	<OnboardingTour />

	{#if greetingVisible}
		<div
			class="greeting-splash"
			class:greeting-splash--exit={greetingExiting}
			aria-live="polite"
			aria-label={greeting()}
		>
			<p class="greeting-splash-text">{greeting()}</p>
		</div>
	{/if}
{:else if loadError}
	<div class="dashboard">
		<p class="load-error">
			Couldn't load your data.
			<button class="retry-btn" onclick={() => invalidateAll()}>Retry</button>
		</p>
	</div>
{:else}
	<div class="dashboard">
		<section class="hero" aria-hidden="true">
			<div class="skel skel-label"></div>
			<div class="skel skel-hero"></div>
			<div class="skel skel-sub"></div>
		</section>
		<div class="runway-card" aria-hidden="true">
			<div class="skel skel-label" style="width:60px"></div>
			<div class="skel" style="height:28px;width:120px;margin-top:4px"></div>
		</div>
		<section class="ledger-section">
			<div class="skel skel-section-head"></div>
			{#each [1, 2, 3] as n (n)}
				<div class="skel skel-ledger-row"></div>
			{/each}
		</section>
	</div>
{/if}

<style>
	.dashboard {
		padding: var(--space-6);
		display: flex;
		flex-direction: column;
		gap: var(--space-6);
	}

	/* Desktop and tablet: a single calm, centred column (a wider version of the
	   mobile layout) instead of a fragile two-column grid that broke when an
	   optional section was present. Robust at every width. */
	@media (min-width: 768px) {
		.dashboard {
			max-width: 600px;
			margin: 0 auto;
			padding: var(--space-8);
		}
	}

	.hero {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-6) 0;
	}

	.hero-label {
		font-size: 0.875rem;
		color: var(--color-text-muted);
		font-weight: 500;
	}

	.hero-sub {
		font-size: 0.875rem;
		color: var(--color-text-subtle);
		min-height: 1.2em;
	}

	/* Over-committed is a genuine attention state: clay, never red alarm. */
	.money-hero.over-committed {
		color: var(--color-clay);
	}

	/* Starting-balance nudge */
	.balance-nudge {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-4) var(--space-5);
		background: var(--color-surface-subtle);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.bn-title {
		font-size: 0.9375rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.bn-sub {
		font-size: 0.8125rem;
		color: var(--color-text-muted);
	}

	.bn-row {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin-top: var(--space-1);
	}

	.bn-currency {
		font-family: var(--font-display);
		font-size: 1.25rem;
		color: var(--color-text-muted);
	}

	.bn-input {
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

	.bn-input:focus {
		outline: none;
		border-color: var(--color-gold);
	}

	.bn-set {
		flex: none;
		height: 44px;
		padding: 0 var(--space-5);
		background: var(--color-text);
		color: var(--color-surface);
		font-weight: 600;
		border: none;
		border-radius: var(--radius-md);
		cursor: pointer;
		font-family: inherit;
	}

	.bn-set:disabled {
		opacity: 0.4;
		cursor: not-allowed;
	}

	.breakdown {
		display: flex;
		flex-direction: column;
		padding: var(--space-4) var(--space-5);
		background: var(--color-surface-subtle);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.breakdown-row {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-4);
		padding: var(--space-2) 0;
	}

	.breakdown-label {
		font-size: 0.9375rem;
		color: var(--color-text-muted);
		display: flex;
		flex-direction: column;
	}

	.breakdown-note {
		font-size: 0.75rem;
		color: var(--color-text-subtle);
	}

	.breakdown-amount {
		font-size: 0.9375rem;
		font-weight: 600;
		color: var(--color-text);
		white-space: nowrap;
	}

	.breakdown-amount.muted {
		color: var(--color-text-muted);
		font-weight: 500;
	}

	/* Tappable breakdown row: surfaces the Obligations page where its number lives. */
	.breakdown-row--link {
		text-decoration: none;
		color: inherit;
		margin: 0 calc(var(--space-2) * -1);
		padding-left: var(--space-2);
		padding-right: var(--space-2);
		border-radius: var(--radius-sm);
		transition: background var(--duration-fast) var(--ease-out);
	}

	.breakdown-row--link:hover {
		background: var(--color-surface);
	}

	/* Expandable "Reserved for essentials" toggle */
	.breakdown-toggle {
		background: none;
		border: none;
		padding: 0;
		margin: 0;
		text-align: left;
		cursor: pointer;
		font: inherit;
		color: var(--color-text-muted);
	}

	.breakdown-toggle:disabled {
		cursor: default;
	}

	.toggle-head {
		display: flex;
		align-items: center;
		gap: var(--space-1);
		font-size: 0.9375rem;
	}

	.toggle-chevron {
		display: inline-flex;
		color: var(--color-text-subtle);
	}

	.essentials-list {
		list-style: none;
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
		margin: 0 0 var(--space-2) var(--space-3);
		padding: var(--space-2) 0 var(--space-1) var(--space-3);
		border-left: 2px solid var(--color-border);
	}

	.essential-row {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-4);
	}

	.essential-name {
		font-size: 0.875rem;
		color: var(--color-text-muted);
	}

	.essential-amount {
		font-size: 0.8125rem;
		color: var(--color-text-subtle);
		white-space: nowrap;
	}

	/* The answer dominates: Fraunces, larger, full ink. */
	.breakdown-total {
		margin-top: var(--space-2);
		padding-top: var(--space-3);
		border-top: 1px solid var(--color-border);
		align-items: center;
	}

	.breakdown-total .breakdown-label {
		font-size: 1.0625rem;
		font-weight: 700;
		color: var(--color-text);
	}

	.breakdown-amount.total-amount {
		font-family: var(--font-display);
		font-size: 1.375rem;
		font-weight: 700;
		color: var(--color-text);
	}

	/* Runway: compact forward signal. Calm, not loud. */
	.runway-card {
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
		padding: var(--space-4) var(--space-5);
		background: var(--color-surface-subtle);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.runway-label {
		font-size: 0.8125rem;
		font-weight: 500;
		color: var(--color-text-muted);
		display: flex;
		align-items: center;
		gap: var(--space-1);
	}

	.runway-days {
		font-family: var(--font-display);
		font-size: 1.75rem;
		font-weight: 700;
		color: var(--color-text);
		font-variant-numeric: tabular-nums lining-nums;
		line-height: 1.1;
	}

	.runway-basis {
		font-size: 0.75rem;
		color: var(--color-text-subtle);
		margin-top: -2px;
	}

	.runway-extra {
		font-size: 0.8125rem;
		color: var(--color-text-muted);
		margin-top: var(--space-2);
	}

	/* ── Settle card (opens the settle popup) ──────────────────────────────────────── */
	.fresh-link {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		align-self: flex-start;
		min-height: var(--tap-target);
		padding: 0 var(--space-4);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-full);
		color: var(--color-text);
		font-size: 0.9375rem;
		font-weight: 500;
		text-decoration: none;
	}

	.welcome-card {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-4) var(--space-5);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-lg);
		background: var(--color-surface);
	}

	.welcome-title {
		font-weight: 600;
		color: var(--color-text);
	}

	.welcome-sub {
		font-size: 0.875rem;
		color: var(--color-text-muted);
	}

	.welcome-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
		margin-top: var(--space-2);
	}

	.welcome-primary,
	.welcome-secondary {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-height: var(--tap-target);
		padding: 0 var(--space-4);
		border-radius: var(--radius-full);
		font-family: inherit;
		font-size: 0.9375rem;
		font-weight: 600;
		cursor: pointer;
		text-decoration: none;
	}

	.welcome-primary {
		background: var(--color-gold);
		color: var(--color-ink);
		border: 1px solid var(--color-gold);
	}

	.welcome-secondary {
		background: transparent;
		color: var(--color-text);
		border: 1px solid var(--color-border);
	}

	.settle-card {
		background: var(--color-surface);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
	}

	.settle-head {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		width: 100%;
		padding: var(--space-3) var(--space-4);
		background: none;
		border: none;
		cursor: pointer;
		font-family: inherit;
		text-align: left;
		min-height: var(--tap-target);
	}

	/* Mid-cycle: a quiet reminder, no disc accent. */
	.settle-card--quiet .harbour-disc {
		background: transparent;
		color: var(--color-text-subtle);
	}

	.settle-chevron {
		margin-left: auto;
		display: flex;
		color: var(--color-text-subtle);
	}

	/* ── Collapsed past cycles ─────────────────────────────────────────────── */
	.cycle-fresh {
		font-size: 0.875rem;
		color: var(--color-text-muted);
		padding: var(--space-3) 0;
	}

	.cycle-group {
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		margin-top: var(--space-2);
		background: var(--color-surface);
	}

	.cycle-summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2);
		padding: var(--space-3) var(--space-4);
		cursor: pointer;
		min-height: var(--tap-target);
		list-style: none;
		font-size: 0.875rem;
	}

	.cycle-summary::-webkit-details-marker {
		display: none;
	}

	.cycle-summary::before {
		content: '▸';
		color: var(--color-text-subtle);
		margin-right: var(--space-2);
	}

	.cycle-group[open] .cycle-summary::before {
		content: '▾';
	}

	.cycle-range {
		flex: 1;
		font-weight: 600;
		color: var(--color-text);
	}

	.cycle-meta {
		color: var(--color-text-muted);
		font-variant-numeric: tabular-nums;
	}

	.cycle-group .ledger {
		padding: 0 var(--space-4) var(--space-2);
	}

	.harbour-disc {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		width: 40px;
		height: 40px;
		border-radius: var(--radius-full);
		background: var(--color-surface-subtle);
		color: var(--color-text);
	}

	.harbour-text {
		display: flex;
		flex-direction: column;
		gap: 1px;
		flex: 1;
		min-width: 0;
	}

	.harbour-title {
		font-size: 0.9375rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.harbour-sub {
		font-size: 0.8125rem;
		color: var(--color-text-muted);
	}

	.ledger-section {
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
		padding: var(--space-2) 0;
		border-bottom: 1px solid var(--color-border);
	}

	/* Tappable area spanning description + amount. Invisible button wrapper. */
	.row-tap {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		flex: 1;
		min-width: 0;
		background: none;
		border: none;
		padding: 0;
		text-align: left;
		cursor: pointer;
		color: inherit;
		font: inherit;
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

	.ledger-repeats {
		display: inline-flex;
		flex: none;
		color: var(--color-text-muted);
	}

	.ledger-note {
		display: block;
		font-size: 0.75rem;
		color: var(--color-text-subtle);
		margin-top: 2px;
		font-style: italic;
	}

	/* Attribution on its own calm line, not crammed into the meta. */
	.ledger-by {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		margin-top: 4px;
		font-size: 0.75rem;
		color: var(--color-text-subtle);
	}

	.by-name {
		line-height: 1;
	}

	.by-avatar {
		flex: none;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 18px;
		height: 18px;
		border-radius: var(--radius-full);
		background: color-mix(in srgb, var(--color-text) 12%, transparent);
		color: var(--color-text-muted);
		font-size: 0.625rem;
		font-weight: 600;
		overflow: hidden;
		text-transform: uppercase;
	}

	.by-avatar-img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.ledger-time {
		font-size: 0.75rem;
		color: var(--color-text-subtle);
		font-variant-numeric: tabular-nums;
	}

	.meta-sep {
		color: var(--color-text-subtle);
	}

	.ledger-amount {
		flex: none;
		font-size: 0.9375rem;
		font-weight: 600;
	}

	/* Subtle, low-emphasis delete. 44px tap target, muted until hover. */
	.row-delete {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		width: var(--tap-target);
		height: var(--tap-target);
		min-width: var(--tap-target);
		border: none;
		background: transparent;
		color: var(--color-text-subtle);
		border-radius: var(--radius-full);
		cursor: pointer;
		opacity: 0.5;
		transition:
			opacity var(--duration-fast) var(--ease-out),
			color var(--duration-fast) var(--ease-out);
	}

	.row-delete:hover {
		opacity: 1;
		color: var(--color-clay);
	}

	/* FAB: gold, bottom-right above nav */
	.fab {
		position: fixed;
		bottom: calc(var(--nav-height) + var(--space-4));
		right: var(--space-6);
		width: 56px;
		height: 56px;
		min-width: 56px;
		border-radius: var(--radius-full);
		background: var(--color-gold);
		color: var(--color-ink);
		border: none;
		display: flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
		box-shadow: 0 4px 16px rgba(224, 168, 46, 0.35);
		transition:
			transform var(--duration-fast) var(--ease-out),
			box-shadow var(--duration-fast) var(--ease-out);
		z-index: var(--z-overlay);
	}

	.fab:active {
		transform: scale(0.95);
		box-shadow: 0 2px 8px rgba(224, 168, 46, 0.25);
	}

	/* Skeleton loading state */
	.skel {
		background: var(--color-surface-subtle);
		border-radius: var(--radius-sm);
		animation: skel-pulse 1.4s ease-in-out infinite;
	}

	@keyframes skel-pulse {
		0%, 100% { opacity: 1; }
		50% { opacity: 0.5; }
	}

	.skel-label {
		height: 14px;
		width: 100px;
		margin-bottom: var(--space-2);
	}

	.skel-hero {
		height: 48px;
		width: 180px;
		margin-bottom: var(--space-2);
	}

	.skel-sub {
		height: 14px;
		width: 240px;
	}

	.skel-section-head {
		height: 18px;
		width: 80px;
	}

	.skel-ledger-row {
		height: 48px;
		width: 100%;
		margin-top: var(--space-2);
	}

	/* Error state */
	.load-error {
		font-size: 0.9375rem;
		color: var(--color-text-muted);
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: var(--space-6) 0;
	}

	.retry-btn {
		background: none;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		padding: var(--space-1) var(--space-3);
		font-size: 0.875rem;
		color: var(--color-text-muted);
		cursor: pointer;
	}

	.retry-btn:hover {
		border-color: var(--color-text-subtle);
		color: var(--color-text);
	}

	/* Greeting splash — appears once per session, fades quickly */
	.greeting-splash {
		position: fixed;
		inset: 0;
		z-index: 700;
		display: flex;
		align-items: center;
		justify-content: center;
		background: var(--color-surface);
		pointer-events: none;
		animation: greeting-in 0.25s ease-out forwards;
	}

	.greeting-splash--exit {
		animation: greeting-out 0.6s ease-in forwards;
	}

	.greeting-splash-text {
		font-family: var(--font-display);
		font-size: clamp(1.5rem, 6vw, 2.25rem);
		font-weight: 700;
		color: var(--color-text);
		text-align: center;
		padding: var(--space-6);
	}

	@keyframes greeting-in {
		from { opacity: 0; }
		to { opacity: 1; }
	}

	@keyframes greeting-out {
		from { opacity: 1; }
		to { opacity: 0; }
	}

	.ledger-header {
		display: flex;
		align-items: baseline;
		gap: var(--space-2);
	}

	.see-all-link {
		margin-left: auto;
		font-size: 0.875rem;
		color: var(--color-text-muted);
		text-decoration: none;
	}

	.see-all-link:hover {
		color: var(--color-text);
	}
</style>
