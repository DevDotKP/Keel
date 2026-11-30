<script lang="ts">
	// Overdrawn accounts: the decimal keypad has no minus key (iOS), so the sign
	// is its own explicit choice next to the amount, never a typed character.
	let { checked = $bindable(false), id }: { checked?: boolean; id: string } = $props();
</script>

<label class="below-zero" for={id}>
	<input {id} type="checkbox" bind:checked />
	<span>My bank balance is below zero</span>
</label>

<style>
	.below-zero {
		display: inline-flex;
		align-items: center;
		gap: var(--space-2);
		align-self: flex-start;
		min-height: var(--tap-target);
		font-size: 0.875rem;
		color: var(--color-text-muted);
		cursor: pointer;
	}

	.below-zero input {
		flex: none;
		width: 20px;
		height: 20px;
		margin: 0;
		padding: 0;
		accent-color: var(--color-clay);
	}
</style>
