// Provides the happy-dom window that the DOM-based fixtures run against.
//
// happy-dom gives the tests a real DOM (node identity, attribute reflection,
// shadow roots, MutationObserver and the CSS cascade), so the fixtures no
// longer need hand-written element stubs. It performs no layout, so geometry
// (`clientWidth`, `getBoundingClientRect`) is still modeled by each fixture.

import './_globals.ts';
import { Window } from 'happy-dom';

/** URL every fixture page is opened at. */
export const PAGE_URL = 'https://www.youtube.com/watch?v=yt-lcf-fixture';

/**
 * Opens a happy-dom window. The returned window is async-disposable, so a test that
 * creates one directly binds it with `await using window = createWindow()`, and a
 * fixture that creates one makes itself async-disposable so the test binds the
 * fixture instead.
 *
 * The teardown has to be awaited: closing a window resolves its pending async work,
 * and an un-awaited teardown leaves that work running into the next test,
 * where `--sanitize-ops`/`--sanitize-resources` reports it as a leaked timer.
 */
export function createWindow(url: string = PAGE_URL): Window & AsyncDisposable {
	const window = new Window({ url });
	Object.defineProperty(window, Symbol.asyncDispose, { value: () => window.happyDOM.close() });
	return window as Window & AsyncDisposable;
}

/**
 * Lets queued microtasks (mutation observer callbacks, promise chains) run.
 */
export async function settle() {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}
