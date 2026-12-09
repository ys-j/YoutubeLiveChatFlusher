// The injection runs against two happy-dom windows: the opener page and the
// document picture-in-picture window it receives. Nodes, events, stylesheets,
// attributes, listener removal through AbortSignal and the animation-frame
// bookkeeping are all real; only the browser APIs YouTube itself owns (`setSize`,
// `wakeUpControls`) and the Document PiP API are modeled here.
import './_globals.ts';

import { assertEquals, assertStrictEquals } from '@std/assert';
import { assertSpyCalls, MethodSpy, spy } from '@std/testing/mock';
import initPip from '../src/injections/pip.mjs';
import { createWindow } from './_window.ts';
import type { Size } from './_layout_dom.ts';

/** The utils module, re-exported via a data URL so the injected script can import it. */
const utilsPath = `data:text/javascript,export * from ${JSON.stringify(new URL('../src/modules/utils.mjs', import.meta.url).href)}`;

const HOTKEYS = Object.freeze({
	layer: { key: 'l', alt: false, insensitive: false },
	panel: { key: 'p', alt: false, insensitive: false },
	pip: { key: 'x', alt: false, insensitive: true },
});

const MARKER_TEXT = 'Now playing in picture-in-picture mode';

/** Menu triggers that a hotkey pressed inside the PiP window clicks. */
const TRIGGER_SELECTORS = Object.freeze(['#yt-lcf-cb', '#yt-lcf-pm', '#yt-lcf-pp']);

/**
 * Opens a PiP session and returns the handles the tests drive. Calls the injected
 * script makes on the modeled player methods are recorded with spies.
 */
async function fixture({ playerStylesReady = true } = {}) {
	const top = createWindow();
	const pipWindow = createWindow();
	const document = top.document;
	const pipDocument = pipWindow.document;
	pipWindow.innerWidth = 640;
	pipWindow.innerHeight = 360;

	/** Copied player styles load asynchronously, which moves the video on first paint. */
	const playerState = { stylesReady: playerStylesReady };

	document.documentElement.setAttribute('lang', 'en');
	document.body.dataset.browser = 'chrome';
	const pageStyles = document.createElement('style');
	pageStyles.textContent = 'h1.ytd-watch-metadata { font-size: 18px }';
	document.head.append(pageStyles);

	const watchTitle = document.createElement('h1');
	watchTitle.className = 'ytd-watch-metadata';
	watchTitle.textContent = 'Live title';
	const menu = document.createElement('button');
	menu.id = 'yt-lcf-pp';
	document.body.append(watchTitle, menu);

	const parent = document.createElement('div');
	parent.id = 'player-container-inner';
	// happy-dom performs no layout, so the box the API measures through the
	// player container's parent is modeled here.
	Object.defineProperty(parent, 'clientWidth', { configurable: true, get: () => 1280 });
	Object.defineProperty(parent, 'clientHeight', { configurable: true, get: () => 720 });

	const container = document.createElement('div');
	container.id = 'player-container';
	const video = document.createElement('video');
	const player = Object.assign(document.createElement('div'), {
		id: 'movie_player',
		setSize(_width: number, height: number) {
			// Player styles that have not loaded yet leave the video below the viewport.
			video.style.top = playerState.stylesReady ? '0px' : `${height}px`;
		},
		wakeUpControls() {},
	});
	const overlay = document.createElement('div');
	overlay.className = 'ytp-iv-video-content';
	const settings = document.createElement('button');
	settings.className = 'ytp-settings-button';
	settings.setAttribute('aria-expanded', 'true');
	player.append(video, overlay, settings);
	const layer = document.createElement('div');
	layer.id = 'yt-lcf-layer';
	container.append(player, layer);
	parent.append(container);
	document.body.append(parent);

	// The menu and its hotkey triggers exist in the PiP window as well as the page.
	const triggerClicks = new Map<string, MethodSpy>();
	for (const selector of TRIGGER_SELECTORS) {
		const trigger = pipDocument.createElement('button');
		trigger.id = selector.slice(1);
		pipDocument.body.append(trigger);
		triggerClicks.set(selector, spy(trigger, 'click'));
	}

	const setSize = spy(player, 'setSize');
	const wakeUpControls = spy(player, 'wakeUpControls');
	const settingsClick = spy(settings, 'click');

	// Anything the script forwards lands on the opener document, so one listener records it.
	const openerKeydown = spy();
	document.addEventListener('keydown', openerKeydown);

	// The injection relocates the marker out of the page and later removes it, so it
	// is captured when the injection inserts it rather than looked up afterwards.
	let marker: HTMLElement | null = null;
	const markerObserver = new top.MutationObserver(records => {
		for (const { addedNodes } of records) {
			for (const node of addedNodes) {
				if (node instanceof top.HTMLElement && node.id === 'yt-lcf-pip-marker') {
					marker = node as unknown as HTMLElement;
				}
			}
		}
	});
	markerObserver.observe(document.body, { childList: true, subtree: true });

	// The player container reaching the PiP document is what makes the session open.
	const inserted = new Promise(resolve => {
		const observer = new pipWindow.MutationObserver(() => {
			if (!pipDocument.body.contains(container)) return;
			observer.disconnect();
			resolve(undefined);
		});
		observer.observe(pipDocument.body, { childList: true });
	});

	// The frames the injection queues are driven by the tests, since a PiP window's
	// first paint is what the tests need to place in time relative to resizes.
	const frames: (FrameRequestCallback | undefined)[] = [];
	// @ts-expect-error: read-only in happy-dom
	pipWindow.requestAnimationFrame = (callback: FrameRequestCallback) => {
		frames.push(callback);
		return frames.length;
	};
	// @ts-expect-error: read-only in happy-dom
	pipWindow.cancelAnimationFrame = (id: number) => {
		frames[id - 1] = undefined;
	};

	const dppi = {
		window: null as unknown,
		requests: [] as [number, number][],
		// The menu closes the open settings panel just before requesting the window.
		settingsClosedAtRequest: false,
		requestWindow({ width, height }: Size) {
			this.requests.push([width, height]);
			this.settingsClosedAtRequest = settingsClick.calls.length > 0;
			this.window = pipWindow;
			return Promise.resolve(pipWindow);
		},
	};
	Object.defineProperty(top, 'documentPictureInPicture', { configurable: true, value: dppi });

	new Function(
		'document', 'top', 'self', 'MouseEvent', 'KeyboardEvent',
		`return (${initPip.toString()});`
	)(
		document, top, top, top.MouseEvent, top.KeyboardEvent,
	)(
		'data:text/javascript,export const logger = { info() {}, warn() {} };',
		{ cssUrl: 'data:text/css,', pipMarkerText: MARKER_TEXT, utilsPath, hotkeys: HOTKEYS },
	);
	menu.click();
	// A bounded wait for the injection to move the player, so a regression fails fast
	// rather than hanging. The guard timer is cleared as soon as either side settles.
	let guard: ReturnType<typeof setTimeout> | undefined;
	const opened = await Promise.race([
		inserted.then(() => true),
		new Promise(resolve => {
			guard = setTimeout(() => resolve(false), 5000);
		}),
	]);
	if (guard !== undefined) clearTimeout(guard);
	assertEquals(opened, true, 'the injection never moved the player into the PiP window.');

	return {
		// Disposing the fixture closes both windows the injection runs against.
		async [Symbol.asyncDispose]() {
			await top.happyDOM.close();
			await pipWindow.happyDOM.close();
		},
		top,
		document,
		pipWindow,
		pipDocument,
		parent,
		container,
		layer,
		player,
		video,
		overlay,
		settings,
		menu,
		setSize,
		wakeUpControls,
		settingsClick,
		/** Sizes the script passed to `requestWindow`, in call order. */
		get requestedSizes() {
			return dppi.requests;
		},
		/** Whether the settings panel was already closed when the window was requested. */
		get settingsClosedAtRequest() {
			return dppi.settingsClosedAtRequest;
		},
		/** The marker the injection left in the opener document, even once removed. */
		get marker() {
			return marker;
		},
		get pipTitle() {
			return pipDocument.querySelector('title');
		},
		/** PiP `<style>` nodes copied or injected into the PiP document head. */
		get pipStyles() {
			return [...pipDocument.head.querySelectorAll('style')];
		},

		/** Sizes the script passed to setSize, in call order. */
		get sizes() {
			return setSize.calls.map(call => [call.args[0], call.args[1]]);
		},
		/** Menu triggers clicked by a PiP-window hotkey, keyed by selector. */
		get clicks() {
			return Object.fromEntries([...triggerClicks].map(([s, t]) => [s, t.calls.length]));
		},
		/** Keys the script forwarded to the opener document, in order. */
		get forwarded() {
			return openerKeydown.calls.map(call => call.args[0].key);
		},

		/** Runs the queued requestAnimationFrame callbacks (the deferred initial resize). */
		renderFrame() {
			for (const callback of frames.splice(0, frames.length)) callback?.(0);
		},
		setPlayerStylesReady(ready: boolean) {
			playerState.stylesReady = ready;
		},
		setVideoTitle(title: string) {
			watchTitle.textContent = title;
		},
		navigate: () => top.dispatchEvent(new top.Event('yt-navigate-finish')),
		close: () => pipWindow.dispatchEvent(new pipWindow.Event('pagehide')),
		/** Reports a copied stylesheet as finished loading in the PiP document. */
		pipStylesLoaded: () => pipDocument.head.dispatchEvent(new pipWindow.Event('load')),
		pipKey: (init: Record<string, unknown>) => pipWindow.dispatchEvent(new pipWindow.KeyboardEvent('keydown', init)),
		parentKey: (init: Record<string, unknown>) => top.dispatchEvent(new top.KeyboardEvent('keydown', init)),
		pipMouse: (type: string, init: Record<string, unknown> = {}) => pipWindow.dispatchEvent(new pipWindow.MouseEvent(type, init)),
		resizeWindow(width: number, height: number) {
			pipWindow.innerWidth = width;
			pipWindow.innerHeight = height;
			pipWindow.dispatchEvent(new pipWindow.Event('resize'));
		},
	};
}

Deno.test('PiP fits the native player on its first rendered frame', async () => {
	await using f = await fixture();
	assertEquals(f.sizes, []);
	f.renderFrame();
	assertEquals(f.sizes, [[640, 360]]);
});

Deno.test('PiP puts the video in view after delayed player styles load, without resizing the window', async () => {
	await using f = await fixture({ playerStylesReady: false });
	f.renderFrame();
	assertEquals(f.video.style.top, '360px');
	f.setPlayerStylesReady(true);
	f.pipStylesLoaded();
	f.pipStylesLoaded();
	f.renderFrame();
	assertEquals(f.video.style.top, '0px');
	assertEquals(f.sizes, [[640, 360], [640, 360]]);
});

Deno.test('PiP resizes the whole player synchronously on every window resize', async () => {
	await using f = await fixture();
	f.renderFrame();
	f.resizeWindow(900, 600);
	f.resizeWindow(320, 480);
	assertEquals(f.sizes, [[640, 360], [900, 600], [320, 480]]);
});

Deno.test('PiP leaves the marker in the opener document and relocates only the player', async () => {
	await using f = await fixture();
	assertStrictEquals(f.container.parentElement, f.pipDocument.body);
	assertStrictEquals(f.marker?.parentElement, f.parent);
	assertEquals(f.marker?.textContent, MARKER_TEXT);
	assertEquals(f.video.style.pointerEvents, 'none');
	assertEquals(f.overlay.style.pointerEvents, 'none');
	f.close();
	assertStrictEquals(f.container.parentElement, f.parent);
	assertEquals(f.marker?.parentElement, null);
});

Deno.test('PiP mirrors the page into the PiP document', async () => {
	await using f = await fixture();
	assertEquals(f.requestedSizes, [[1280, 720]]);
	// The page's own sheet is re-serialized from its rules, and the injection's
	// layout CSS is appended as its own style plus a link to the bundled sheet.
	assertEquals(f.pipStyles.length, 2);
	assertEquals(f.pipStyles[0].textContent.includes('font-size: 18px'), true);
	assertEquals(f.pipStyles[1].textContent.includes('.ytp-fullscreen-button{display:none!important}'), true);
	assertEquals([...f.pipDocument.head.querySelectorAll('link')].map(link => link.href), ['data:text/css,']);
});

Deno.test('PiP closes settings and wakes native controls on mouse movement', async () => {
	await using f = await fixture();
	assertEquals(f.settingsClosedAtRequest, true);
	assertSpyCalls(f.settingsClick, 1);
	f.pipMouse('mousemove');
	assertSpyCalls(f.wakeUpControls, 1);
});

type MouseEventMock = {
	type: string;
	x: number;
	y: number;
	buttons: number;
};

Deno.test('PiP forwards mouse movement and release to the opener drag listeners', async () => {
	await using f = await fixture();
	const received: MouseEventMock[] = [];
	for (const type of ['mousemove', 'mouseup']) {
		f.document.addEventListener(type, e => {
			const ev = e as unknown as MouseEvent;
			received.push({
				type: ev.type,
				x: ev.clientX,
				y: ev.clientY,
				buttons: ev.buttons,
			});
		});
	}
	f.pipMouse('mousemove', { clientX: 250, clientY: 330, buttons: 1 });
	f.pipMouse('mouseup', { clientX: 400, clientY: 330, buttons: 0 });
	assertEquals(received, [
		{ type: 'mousemove', x: 250, y: 330, buttons: 1 },
		{ type: 'mouseup', x: 400, y: 330, buttons: 0 },
	]);
	assertSpyCalls(f.wakeUpControls, 1);
	f.close();
	f.pipMouse('mouseup', { clientX: 500, clientY: 330 });
	assertEquals(received.length, 2);
});

Deno.test('closing PiP restores native layout and stops PiP resize callbacks', async () => {
	await using f = await fixture();
	f.renderFrame();
	f.pipStylesLoaded();
	f.close();
	assertEquals(f.sizes, [[640, 360], [1280, 720]]);
	f.pipStylesLoaded();
	f.renderFrame();
	f.video.dispatchEvent(new f.top.Event('loadeddata'));
	f.video.dispatchEvent(new f.top.Event('loadedmetadata'));
	assertEquals(f.sizes.length, 2);
	assertEquals(f.video.style.pointerEvents, '');
	assertEquals(f.overlay.style.pointerEvents, '');
});

Deno.test('PiP updates the PiP title on navigation and stops after closing', async () => {
	await using f = await fixture();
	assertEquals(f.pipTitle?.textContent, 'Live title');
	f.setVideoTitle('Another video');
	f.navigate();
	assertEquals(f.pipTitle?.textContent, 'Another video');
	f.close();
	f.setVideoTitle('After closing');
	f.navigate();
	assertEquals(f.pipTitle?.textContent, 'Another video');
});

Deno.test('PiP hotkeys inside the PiP window click their trigger without forwarding', async () => {
	await using f = await fixture();
	f.pipKey({ key: 'l' });
	f.pipKey({ key: 'p' });
	assertEquals(f.clicks, { '#yt-lcf-cb': 1, '#yt-lcf-pm': 1, '#yt-lcf-pp': 0 });
	assertEquals(f.forwarded, []);
});

Deno.test('PiP hotkeys respect case sensitivity and forward unmatched keys', async () => {
	await using f = await fixture();
	// The layer hotkey is case-sensitive, so Shift+L must not click it; it forwards instead.
	f.pipKey({ key: 'L', shiftKey: true });
	assertEquals(f.forwarded, ['L']);
	// The pip hotkey is case-insensitive, so Shift+X clicks it without forwarding.
	f.pipKey({ key: 'X', shiftKey: true });
	assertEquals(f.clicks['#yt-lcf-cb'], 0);
	assertEquals(f.clicks['#yt-lcf-pp'], 1);
	assertEquals(f.forwarded, ['L']);
});

Deno.test('PiP forwards parent-window hotkeys to the PiP window', async () => {
	await using f = await fixture();
	f.parentKey({ key: 'l' });
	assertEquals(f.clicks['#yt-lcf-cb'], 1);
	// A case-insensitive hotkey also matches an uppercase press on the parent.
	f.parentKey({ key: 'X', shiftKey: true });
	assertEquals(f.clicks['#yt-lcf-pp'], 1);
});

Deno.test('PiP swallows YouTube player shortcuts instead of forwarding them', async () => {
	await using f = await fixture();
	const pipKeydown = spy();
	f.pipWindow.addEventListener('keydown', pipKeydown);
	// 'f' is a player shortcut, so the parent must not transfer it to the PiP window.
	f.parentKey({ key: 'f' });
	assertSpyCalls(pipKeydown, 0);
	// ...and a PiP-window 'f' must not be transferred back to the parent.
	f.pipKey({ key: 'f' });
	assertEquals(f.forwarded, []);
});
