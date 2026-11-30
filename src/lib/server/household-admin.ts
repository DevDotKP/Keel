/**
 * True when the user may reset, undo or delete a household's ledger: the owner of a
 * personal household (household id equals user id) or a member with the admin role.
 */
export async function isHouseholdAdmin(db: D1Database, userId: string, householdId: string): Promise<boolean> {
	if (userId === householdId) return true;
	const row = await db
		.prepare("SELECT 1 AS ok FROM household_members WHERE household_id = ? AND user_id = ? AND role = 'admin'")
		.bind(householdId, userId)
		.first();
	return !!row;
}

/** True when the user belongs to the household at all. */
export async function isHouseholdMember(db: D1Database, userId: string, householdId: string): Promise<boolean> {
	if (userId === householdId) return true;
	const row = await db
		.prepare('SELECT 1 AS ok FROM household_members WHERE household_id = ? AND user_id = ?')
		.bind(householdId, userId)
		.first();
	return !!row;
}
