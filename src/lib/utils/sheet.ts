// Shared behaviour for modal bottom sheets. Both are actions on the sheet
// element, so they switch on when the sheet mounts and off when it leaves.

const FOCUSABLE =
	'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Keep Tab focus inside the sheet, and move focus into it on open. */
export function focusTrap(node: HTMLElement) {
	const getEls = () => [...node.querySelectorAll<HTMLElement>(FOCUSABLE)];

	function onKeydown(e: KeyboardEvent) {
		if (e.key !== 'Tab') return;
		const els = getEls();
		if (!els.length) return;
		const first = els[0];
		const last = els[els.length - 1];
		if (e.shiftKey) {
			if (document.activeElement === first) {
				e.preventDefault();
				last.focus();
			}
		} else {
			if (document.activeElement === last) {
				e.preventDefault();
				first.focus();
			}
		}
	}

	node.addEventListener('keydown', onKeydown);
	getEls()[0]?.focus();

	return { destroy() { node.removeEventListener('keydown', onKeydown); } };
}

/**
 * Stop the page behind the sheet from scrolling. overflow:hidden alone doesn't
 * prevent background scroll on iOS Safari; position:fixed plus the saved
 * offset is the only reliable cross-platform fix.
 */
export function lockScroll(_node: HTMLElement) {
	const y = window.scrollY;
	const body = document.body.style;
	body.position = 'fixed';
	body.top = `-${y}px`;
	body.width = '100%';

	return {
		destroy() {
			body.position = '';
			body.top = '';
			body.width = '';
			window.scrollTo(0, y);
		}
	};
}
