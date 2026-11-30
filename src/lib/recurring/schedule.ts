// Pure schedule maths for recurring items. No DB, no clock reads.
// Dates are IST calendar days. Month-based frequencies compute "anchor month + k * step"
// and clamp to that month's length, so 31 Jan gives 28 Feb then 31 Mar (no drift).

export type Frequency =
	| 'daily'
	| 'weekly'
	| 'bi_weekly'
	| 'monthly'
	| 'bi_monthly'
	| 'quarterly'
	| 'half_yearly'
	| 'yearly';

export interface ScheduleRule {
	frequency: string | null;
	start_date: string | null; // 'YYYY-MM-DD' (a time part is ignored)
	next_due_at: string; // UTC ISO, or a date-only string meaning that IST day
	end_date: string | null; // inclusive, compared with the due date
	occurrence_limit: number | null;
	due_time: string | null; // IST 'HH:MM', else 00:00
}

const DAY_STEP: Record<string, number> = { daily: 1, weekly: 7, bi_weekly: 14 };
const MONTH_STEP: Record<string, number> = {
	monthly: 1,
	bi_monthly: 2,
	quarterly: 3,
	half_yearly: 6,
	yearly: 12
};
const MAX_ITER = 20_000;

function daysInMonth(y: number, m0: number): number {
	return new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
}

function ymd(y: number, m0: number, d: number): string {
	return `${String(y).padStart(4, '0')}-${String(m0 + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** The IST calendar day of a stored next_due_at. */
function istDateOf(value: string): string {
	if (!value.includes('T')) return value.slice(0, 10);
	return new Date(Date.parse(value) + 330 * 60_000).toISOString().slice(0, 10);
}

/** next_due_at as an instant. A date-only value means the start of that IST day. */
export function dueInstantMs(value: string): number {
	return value.includes('T') ? Date.parse(value) : Date.parse(`${value}T00:00:00+05:30`);
}

export function anchorDate(rule: ScheduleRule): string {
	return rule.start_date ? rule.start_date.slice(0, 10) : istDateOf(rule.next_due_at);
}

/** The k-th occurrence (k = 0 is the anchor) as an IST date and an offset-stamped instant. */
export function occurrenceAt(rule: ScheduleRule, k: number): { date: string; at: string; ms: number } {
	const freq = rule.frequency ?? 'monthly';
	const [ay, am, ad] = anchorDate(rule).split('-').map(Number);
	let date: string;
	if (freq in DAY_STEP) {
		date = new Date(Date.UTC(ay, am - 1, ad + k * DAY_STEP[freq])).toISOString().slice(0, 10);
	} else {
		const step = MONTH_STEP[freq] ?? 1; // unknown frequency: monthly, as sync does
		const total = am - 1 + k * step;
		const y = ay + Math.floor(total / 12);
		const m0 = ((total % 12) + 12) % 12;
		date = ymd(y, m0, Math.min(ad, daysInMonth(y, m0)));
	}
	const at = `${date}T${rule.due_time ?? '00:00'}:00+05:30`;
	return { date, at, ms: Date.parse(at) };
}

export interface FreshStartPlan {
	skipped: number; // occurrences before the start date: never posted
	toPost: Array<{ date: string; at: string }>; // dated on their due day, +05:30
	nextDueAt: string; // first occurrence after now, UTC ISO
}

/**
 * What a fresh start does to one recurring rule.
 * skipped: occurrences from the rule's current next_due_at up to (not including) startInstant.
 * toPost: occurrences from max(next_due_at, startInstant) up to nowInstant.
 * Stops at end_date (inclusive) and at occurrence_limit, which counts postedCount + skipped.
 */
export function planFreshStart(
	rule: ScheduleRule,
	startInstant: string | number,
	nowInstant: string | number,
	postedCount: number
): FreshStartPlan {
	const startMs = typeof startInstant === 'number' ? startInstant : Date.parse(startInstant);
	const nowMs = typeof nowInstant === 'number' ? nowInstant : Date.parse(nowInstant);
	const nextMs = dueInstantMs(rule.next_due_at);

	// First grid occurrence at or after the stored next_due_at.
	let k = 0;
	while (occurrenceAt(rule, k).ms < nextMs) {
		if (++k > MAX_ITER) throw new Error('planFreshStart: schedule too long to walk');
	}

	const endDate = rule.end_date ? rule.end_date.slice(0, 10) : null;
	let skipped = 0;
	const toPost: FreshStartPlan['toPost'] = [];
	let ended = false;
	for (let steps = 0; ; k++) {
		if (++steps > MAX_ITER) throw new Error('planFreshStart: schedule too long to walk');
		const occ = occurrenceAt(rule, k);
		if (occ.ms > nowMs) {
			return { skipped, toPost, nextDueAt: new Date(occ.ms).toISOString() };
		}
		if (ended) continue; // keep walking only to find the next due date
		if (endDate !== null && occ.date > endDate) {
			ended = true;
			continue;
		}
		if (rule.occurrence_limit !== null && postedCount + skipped + toPost.length >= rule.occurrence_limit) {
			ended = true;
			continue;
		}
		if (occ.ms < startMs) skipped++;
		else toPost.push({ date: occ.date, at: occ.at });
	}
}
