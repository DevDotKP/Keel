// iOS keyboard guard for an app whose body is locked and which scrolls inside
// `.app-scroll`. Two iOS behaviours break that setup:
//  1. Focusing a field shifts the locked body up. After the keyboard goes away the
//     page can stay shifted, with the top of the screen out of reach, and the inner
//     scroller can't pull it back. We put the document back at 0,0 whenever the
//     keyboard is closed. The body never legitimately scrolls, so this is always safe.
//  2. The keyboard covers the lower part of the screen, but the inner scroller is
//     still full height, so a field near the bottom can't scroll clear of it. We
//     publish the keyboard height as --app-kb (padding at the foot of the scroller)
//     and scroll the focused field into view.
// Sheets manage themselves (keyboardAware), so fields inside a dialog are skipped.

const TEXT_FIELD = 'input:not([type="date"]):not([type="time"]):not([type="checkbox"]):not([type="radio"]), textarea, select';

export function guardViewport(): () => void {
	const vv = window.visualViewport;
	const root = document.documentElement;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const kbHeight = () => (vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0);
	const keyboardOpen = () => kbHeight() > 80;

	function resetShift() {
		if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
		if (root.scrollTop !== 0) root.scrollTop = 0;
		if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
	}

	function revealFocused() {
		const el = document.activeElement;
		if (!(el instanceof HTMLElement) || !el.matches(TEXT_FIELD) || el.closest('[role="dialog"]')) return;
		el.scrollIntoView({ block: 'center' });
	}

	function sync() {
		const open = keyboardOpen();
		root.style.setProperty('--app-kb', open ? `${kbHeight()}px` : '0px');
		if (!open) resetShift();
	}

	function onResize() {
		sync();
		if (keyboardOpen()) {
			clearTimeout(timer);
			timer = setTimeout(revealFocused, 120);
		}
	}

	function onFocusIn() {
		if (!keyboardOpen()) return;
		clearTimeout(timer);
		timer = setTimeout(revealFocused, 120);
	}

	function onFocusOut() {
		clearTimeout(timer);
		timer = setTimeout(() => {
			if (!keyboardOpen()) sync();
		}, 200);
	}

	const onScroll = () => {
		if (!keyboardOpen()) resetShift();
	};

	vv?.addEventListener('resize', onResize);
	vv?.addEventListener('scroll', sync);
	window.addEventListener('scroll', onScroll, { passive: true });
	document.addEventListener('focusin', onFocusIn);
	document.addEventListener('focusout', onFocusOut);

	return () => {
		clearTimeout(timer);
		vv?.removeEventListener('resize', onResize);
		vv?.removeEventListener('scroll', sync);
		window.removeEventListener('scroll', onScroll);
		document.removeEventListener('focusin', onFocusIn);
		document.removeEventListener('focusout', onFocusOut);
		root.style.removeProperty('--app-kb');
	};
}
