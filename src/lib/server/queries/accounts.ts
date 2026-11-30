import type { Account } from '$lib/types';

/**
 * The active ledger: the household's first account that is neither deleted nor
 * archived by a Fresh Start. Every account lookup uses this one predicate, so an
 * archived ledger never leaks into a screen. Bind the household id once.
 */
export const ACTIVE_ACCOUNT_WHERE = 'household_id = ? AND deleted_at IS NULL AND archived_at IS NULL';

/** Full SELECT for the active ledger, for callers that batch their own statements. */
export const ACTIVE_ACCOUNT_SQL = `SELECT * FROM accounts WHERE ${ACTIVE_ACCOUNT_WHERE} ORDER BY created_at ASC LIMIT 1`;

/** Return the household's active account, or null. */
export async function getDefaultAccount(db: D1Database, household_id: string): Promise<Account | null> {
	return await db.prepare(ACTIVE_ACCOUNT_SQL).bind(household_id).first<Account>();
}
