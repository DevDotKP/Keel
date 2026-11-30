<script lang="ts">
	import { ChevronLeft, ChevronRight } from 'lucide-svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

<svelte:head><title>Past cycles · Keel</title></svelte:head>

<div class="page">
	<a class="back" href="/settings"><ChevronLeft size={18} aria-hidden="true" /> Settings</a>
	<h1>Past cycles</h1>

	{#if data.cycles.length === 0}
		<p class="muted" data-testid="past-empty">No past cycles. When you start fresh, your old entries wait here.</p>
	{:else}
		<ul class="list">
			{#each data.cycles as c (c.id)}
				<li>
					<a class="row" href="/settings/past-cycles/{c.id}">
						<span>{c.range} · {c.entries} {c.entries === 1 ? 'entry' : 'entries'}</span>
						<ChevronRight size={18} aria-hidden="true" />
					</a>
				</li>
			{/each}
		</ul>
	{/if}
</div>

<style>
	.page {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
		padding: var(--space-4) var(--space-4) calc(var(--nav-height, 64px) + var(--space-8));
		max-width: 560px;
		margin: 0 auto;
	}
	h1 {
		font-size: 1.375rem;
	}
	.back {
		display: inline-flex;
		align-items: center;
		min-height: var(--tap-target);
		color: var(--color-text-muted);
		text-decoration: none;
		font-size: 0.9375rem;
	}
	.muted {
		font-size: 0.9375rem;
		color: var(--color-text-muted);
		line-height: 1.5;
	}
	.list {
		list-style: none;
		margin: 0;
		padding: 0;
		border: 1px solid var(--color-border);
		border-radius: var(--radius-md);
		overflow: hidden;
	}
	.row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		min-height: 56px;
		padding: var(--space-3) var(--space-4);
		color: var(--color-text);
		text-decoration: none;
		border-bottom: 1px solid var(--color-border);
	}
	li:last-child .row {
		border-bottom: none;
	}
</style>
