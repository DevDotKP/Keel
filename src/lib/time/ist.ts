// India Standard Time helpers. Workers run in UTC, so calendar logic that reads
// local getters (getDate, getMonth...) flips cycles at 05:30 IST instead of midnight.
// istNow() returns a Date whose LOCAL getters read IST on any host timezone.

const IST_OFFSET_MIN = 330;

/** A Date whose local getters (getFullYear, getMonth, getDate, getHours...) read IST. */
export function istNow(): Date {
	const now = new Date();
	return new Date(now.getTime() + (IST_OFFSET_MIN + now.getTimezoneOffset()) * 60_000);
}

function ymd(d: Date): string {
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${d.getFullYear()}-${m}-${day}`;
}

/** Today's date in IST, YYYY-MM-DD. */
export function todayIst(): string {
	return ymd(istNow());
}

/** The instant an IST calendar day begins, as an ISO string with the +05:30 offset. */
export function istMidnight(date: string): string {
	return `${date}T00:00:00+05:30`;
}

/** Add whole days to a YYYY-MM-DD date (calendar arithmetic, no timezone). */
export function addDaysYmd(date: string, days: number): string {
	const [y, m, d] = date.split('-').map(Number);
	const t = new Date(Date.UTC(y, m - 1, d + days));
	return t.toISOString().slice(0, 10);
}

/** '1 Dec', or '1 Dec 2025' when the year is not the current IST year. */
export function formatShortDay(date: string): string {
	const [y, m, d] = date.split('-').map(Number);
	const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
	return `${d} ${months[m - 1]}${y === istNow().getFullYear() ? '' : ` ${y}`}`;
}

/** 'October' for a calendar month (plus the year when not the current IST year), else '3 Nov to 2 Dec'. */
export function cycleLabel(start: string, end: string): string {
	const [sy, sm, sd] = start.split('-').map(Number);
	const [ey, em, ed] = end.split('-').map(Number);
	const lastDay = new Date(Date.UTC(sy, sm, 0)).getUTCDate();
	if (sd === 1 && sy === ey && sm === em && ed === lastDay) {
		const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
		return `${months[sm - 1]}${sy === istNow().getFullYear() ? '' : ` ${sy}`}`;
	}
	return `${formatShortDay(start)} to ${formatShortDay(end)}`;
}
