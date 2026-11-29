import './_globals.js';
import { assertEquals } from '@std/assert';
import { assertSpyCalls, spy, stub } from '@std/testing/mock';
import initPip from '../src/injections/pip.mjs';

/** @typedef {EventTarget & Record<string, any>} StubElement */

/**
 * Deno provides neither MouseEvent nor KeyboardEvent, and the injected script reads
 * these key/pointer fields. Only these fields are copied from the init, because an
 * Event carries internal state that must not be carried over when the injected script
 * re-dispatches one it received.
 */
class InputEventStub extends Event {
	key = '';
	shiftKey = false;
	altKey = false;
	ctrlKey = false;
	metaKey = false;
	repeat = false;
	clientX = 0;
	clientY = 0;
	buttons = 0;

	/** @param {string} type @param {Record<string, any>} [init] */
	constructor(type, init = {}) {
		super(type, init);
		// Copy only string-keyed fields: an init that is itself an already-dispatched Event
		// carries enumerable internal state that would break a re-dispatch.
		for (const field of Object.keys(init)) /** @type {Record<string, any>} */ (this)[field] = init[field];
	}
}

/** The utils module, re-exported via a data URL so the injected script can import it. */
const utilsPath = `data:text/javascript,export * from ${JSON.stringify(new URL('../src/modules/utils.mjs', import.meta.url).href)}`;

const HOTKEYS = Object.freeze({
	layer: { key: 'l', alt: false, insensitive: false },
	panel: { key: 'p', alt: false, insensitive: false },
	pip: { key: 'x', alt: false, insensitive: true },
});

const MARKER_TEXT = 'Now playing in picture-in-picture mode';

/** Menu triggers that a hotkey pressed inside the PiP window clicks. */
const TRIGGER_SELECTORS = ['#yt-lcf-cb', '#yt-lcf-pm', '#yt-lcf-pp'];

/**
 * Opens a PiP session against a minimal DOM stub and returns the handles the tests
 * drive. Calls the injected script makes on stub methods are recorded with spies, and
 * forwarded keydowns with a listener, so tests assert on those records rather than on
 * hand-written counters.
 * @param {{ playerStylesReady?: boolean }} [options]
 */
async function fixture({ playerStylesReady = true } = {}) {
	/** @param {StubElement} target @param {...StubElement} nodes */
	const appendTo = (target, ...nodes) => {
		for (const node of nodes) {
			node.parentElement = target;
			target.children.push(node);
		}
	};
	/** @returns {StubElement} */
	const element = () => Object.assign(new EventTarget(), {
		style: {}, dataset: {}, parentElement: null, children: [], tagName: '',
		querySelector: () => null,
		/** @this {StubElement} @param {...StubElement} nodes */
		append(...nodes) { appendTo(this, ...nodes); },
		/** @this {StubElement} @param {StubElement} node */
		before(node) { node.parentElement = this.parentElement; },
		/** @this {StubElement} */
		remove() { this.parentElement = null; },
		/** @this {StubElement} @param {string} key @param {string} value */
		setAttribute(key, value) { this[key] = value; },
	});

	const parent = Object.assign(element(), { clientWidth: 1280, clientHeight: 720 });
	const container = element();
	parent.append(container);
	const menu = element();
	const video = element();
	const overlay = element();
	const head = Object.assign(element(), { playerStylesReady });
	const watchTitle = Object.assign(element(), { textContent: 'Live title' });
	const settings = Object.assign(element(), { click() {} });
	const player = Object.assign(element(), {
		/** @param {number} _width @param {number} height */
		setSize(_width, height) {
			// Player styles that have not loaded yet leave the video below the viewport.
			video.style.top = head.playerStylesReady ? '0px' : `${height}px`;
		},
		wakeUpControls() {},
		/** @param {string} selector */
		querySelector: selector => selector === 'video' ? video
			: selector === '.ytp-iv-video-content' ? overlay
			: selector.startsWith('.ytp-settings-button') ? settings : null,
	});
	container.querySelector = /** @param {string} selector */ selector =>
		selector === '#movie_player' ? player : player.querySelector(selector);

	// A spy keeps the stub's own behaviour, so setSize still models the unstyled case.
	const setSize = spy(player, 'setSize');
	const wakeUpControls = spy(player, 'wakeUpControls');
	const settingsClick = spy(settings, 'click');

	/** @type {Map<string, StubElement>} */
	const triggers = new Map();
	for (const selector of TRIGGER_SELECTORS) {
		const trigger = Object.assign(element(), { click() {} });
		trigger.clickSpy = spy(trigger, 'click');
		triggers.set(selector, trigger);
	}

	const layer = Object.assign(element(), { closest: () => container });
	/** @type {StubElement[]} */
	const created = [];
	const document = Object.assign(new EventTarget(), {
		body: element(), documentElement: { attributes: [] }, styleSheets: [],
		/** @param {string} tagName */
		createElement(tagName) {
			const el = element();
			el.tagName = tagName;
			created.push(el);
			return el;
		},
		/** @param {string} id */
		getElementById: id => id === 'yt-lcf-pp' ? menu : id === 'yt-lcf-layer' ? layer : null,
		/** @param {string} selector */
		querySelector: selector => selector === 'h1.ytd-watch-metadata' ? watchTitle : null,
		contains: () => true,
	});
	container.ownerDocument = document;
	// Anything the script forwards lands on the opener document, so one listener records it.
	const openerKeydown = spy();
	document.addEventListener('keydown', openerKeydown);

	// append() really relocates the node, so the marker must be inserted before the player moves.
	const moved = Promise.withResolvers();
	const pipBody = element();
	stub(pipBody, 'append', /** @param {any} node */ node => {
		appendTo(pipBody, node);
		moved.resolve(undefined);
	});

	const pipWindow = Object.assign(new EventTarget(), {
		innerWidth: 640, innerHeight: 360,
		document: {
			body: pipBody, head, documentElement: { attributes: { setNamedItem() {} } },
			/** @param {string} selector */
			querySelector: selector => triggers.get(selector)
				?? (selector === 'title' ? head.children.find(/** @param {StubElement} el */ el => el.tagName === 'title') ?? null : null),
		},
		/** @type {Map<number, FrameRequestCallback>} */
		frames: new Map(),
		/** @this {any} @param {FrameRequestCallback} callback @returns {number} */
		requestAnimationFrame(callback) {
			this.frames.set(this.frames.size + 1, callback);
			return this.frames.size;
		},
		/** @this {any} @param {number} id */
		cancelAnimationFrame(id) { this.frames.delete(id); },
	});

	const dppi = {
		/** @type {any} */
		window: null,
		// The menu closes the open settings panel just before requesting the window.
		settingsClosedAtRequest: false,
		requestWindow: () => {
			dppi.settingsClosedAtRequest = settingsClick.calls.length > 0;
			dppi.window = pipWindow;
			return Promise.resolve(pipWindow);
		},
	};
	const top = Object.assign(new EventTarget(), { document, documentPictureInPicture: dppi });

	new Function('document', 'top', 'self', 'MouseEvent', 'KeyboardEvent', `return (${initPip.toString()});`)(document, top, top, InputEventStub, InputEventStub)(
		'data:text/javascript,export const logger = { info() {}, warn() {} };',
		{ cssUrl: 'data:text/css,', pipMarkerText: MARKER_TEXT, utilsPath, hotkeys: HOTKEYS },
	);
	menu.dispatchEvent(new Event('click'));
	await moved.promise;

	return {
		top, document, pipWindow, pipHead: head, video, overlay, container, parent,
		setSize, wakeUpControls, settingsClick, settingsClosedAtRequest: dppi.settingsClosedAtRequest,
		marker: /** @type {StubElement} */ (created.find(el => el.id === 'yt-lcf-pip-marker')),
		pipTitle: /** @type {StubElement} */ (pipWindow.document.querySelector('title')),

		/** Sizes the script passed to setSize, in call order. */
		get sizes() { return setSize.calls.map(/** @param {any} call */ call => [call.args[0], call.args[1]]); },
		/** Menu triggers clicked by a PiP-window hotkey, keyed by selector. */
		get clicks() { return Object.fromEntries([...triggers].map(([s, t]) => [s, t.clickSpy.calls.length])); },
		/** Keys the script forwarded to the opener document, in order. */
		get forwarded() { return openerKeydown.calls.map(/** @param {any} call */ call => call.args[0].key); },

		/** Flushes the pending requestAnimationFrame callbacks (the deferred initial resize). */
		renderFrame() {
			const callbacks = Array.from(pipWindow.frames.values());
			pipWindow.frames.clear();
			for (const callback of callbacks) callback(0);
		},
		/** @param {string} title */
		setVideoTitle: title => { watchTitle.textContent = title; },
		navigate: () => top.dispatchEvent(new Event('yt-navigate-finish')),
		close: () => pipWindow.dispatchEvent(new Event('pagehide')),
		/** @param {Record<string, unknown>} init */
		pipKey: init => pipWindow.dispatchEvent(new InputEventStub('keydown', init)),
		/** @param {Record<string, unknown>} init */
		parentKey: init => top.dispatchEvent(new InputEventStub('keydown', init)),
		/** @param {string} type @param {Record<string, unknown>} [init] */
		pipMouse: (type, init) => pipWindow.dispatchEvent(new InputEventStub(type, init)),
		/** @param {number} width @param {number} height */
		resizeWindow(width, height) {
			pipWindow.innerWidth = width;
			pipWindow.innerHeight = height;
			pipWindow.dispatchEvent(new Event('resize'));
		},
	};
}

Deno.test('PiP fits the native player on its first rendered frame', async () => {
	const f = await fixture();
	assertEquals(f.sizes, []);
	f.renderFrame();
	assertEquals(f.sizes, [[640, 360]]);
});

Deno.test('PiP puts the video in view after delayed player styles load, without resizing the window', async () => {
	const f = await fixture({ playerStylesReady: false });
	f.renderFrame();
	assertEquals(f.video.style.top, '360px');
	f.pipHead.playerStylesReady = true;
	f.pipHead.dispatchEvent(new Event('load'));
	f.pipHead.dispatchEvent(new Event('load'));
	f.renderFrame();
	assertEquals(f.video.style.top, '0px');
	assertEquals(f.sizes, [[640, 360], [640, 360]]);
});

Deno.test('PiP resizes the whole player synchronously on every window resize', async () => {
	const f = await fixture();
	f.renderFrame();
	f.resizeWindow(900, 600);
	f.resizeWindow(320, 480);
	assertEquals(f.sizes, [[640, 360], [900, 600], [320, 480]]);
});

Deno.test('PiP leaves the marker in the opener document and relocates only the player', async () => {
	const f = await fixture();
	assertEquals(f.container.parentElement, f.pipWindow.document.body);
	assertEquals(f.marker.parentElement, f.parent);
	assertEquals(f.marker.textContent, MARKER_TEXT);
	assertEquals(f.video.style.pointerEvents, 'none');
	assertEquals(f.overlay.style.pointerEvents, 'none');
	f.close();
	assertEquals(f.container.parentElement, f.parent);
	assertEquals(f.marker.parentElement, null);
});

Deno.test('PiP closes settings and wakes native controls on mouse movement', async () => {
	const f = await fixture();
	assertEquals(f.settingsClosedAtRequest, true);
	assertSpyCalls(f.settingsClick, 1);
	f.pipMouse('mousemove');
	assertSpyCalls(f.wakeUpControls, 1);
});

Deno.test('PiP forwards mouse movement and release to the opener drag listeners', async () => {
	const f = await fixture();
	/** @type {{ type: string, x: number, y: number, buttons: number }[]} */
	const received = [];
	for (const type of ['mousemove', 'mouseup']) {
		f.document.addEventListener(type, e => {
			const ev = /** @type {InputEventStub} */ (e);
			received.push({ type: ev.type, x: ev.clientX, y: ev.clientY, buttons: ev.buttons });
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
	const f = await fixture();
	f.renderFrame();
	f.pipHead.dispatchEvent(new Event('load'));
	f.close();
	assertEquals(f.sizes, [[640, 360], [1280, 720]]);
	f.pipHead.dispatchEvent(new Event('load'));
	f.renderFrame();
	f.video.dispatchEvent(new Event('loadeddata'));
	f.video.dispatchEvent(new Event('loadedmetadata'));
	assertEquals(f.sizes.length, 2);
	assertEquals(f.video.style.pointerEvents, '');
	assertEquals(f.overlay.style.pointerEvents, '');
});

Deno.test('PiP updates the PiP title on navigation and stops after closing', async () => {
	const f = await fixture();
	assertEquals(f.pipTitle.textContent, 'Live title');
	f.setVideoTitle('Another video');
	f.navigate();
	assertEquals(f.pipTitle.textContent, 'Another video');
	f.close();
	f.setVideoTitle('After closing');
	f.navigate();
	assertEquals(f.pipTitle.textContent, 'Another video');
});

Deno.test('PiP hotkeys inside the PiP window click their trigger without forwarding', async () => {
	const f = await fixture();
	f.pipKey({ key: 'l' });
	f.pipKey({ key: 'p' });
	assertEquals(f.clicks, { '#yt-lcf-cb': 1, '#yt-lcf-pm': 1, '#yt-lcf-pp': 0 });
	assertEquals(f.forwarded, []);
});

Deno.test('PiP hotkeys respect case sensitivity and forward unmatched keys', async () => {
	const f = await fixture();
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
	const f = await fixture();
	f.parentKey({ key: 'l' });
	assertEquals(f.clicks['#yt-lcf-cb'], 1);
	// A case-insensitive hotkey also matches an uppercase press on the parent.
	f.parentKey({ key: 'X', shiftKey: true });
	assertEquals(f.clicks['#yt-lcf-pp'], 1);
});

Deno.test('PiP swallows YouTube player shortcuts instead of forwarding them', async () => {
	const f = await fixture();
	const pipKeydown = spy();
	f.pipWindow.addEventListener('keydown', pipKeydown);
	// 'f' is a player shortcut, so the parent must not transfer it to the PiP window.
	f.parentKey({ key: 'f' });
	assertSpyCalls(pipKeydown, 0);
	// ...and a PiP-window 'f' must not be transferred back to the parent.
	f.pipKey({ key: 'f' });
	assertEquals(f.forwarded, []);
});
