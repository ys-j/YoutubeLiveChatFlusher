// The watch page and the chat frame are real happy-dom documents, and the layer,
// layout cache, context menu, settings-menu items and template loading come from
// the production sources themselves, so their element creation, shadow roots,
// observers, attributes and listener lifetimes are the real ones. What stays
// stubbed is the extension API surface, the panel settings form (its template has
// 121 controls and is a separate concern) and chat-message rendering.
import './_globals.ts';

import { assert, assertEquals } from '@std/assert';
import { store, DEFAULT_LINE_HEIGHT } from '../src/modules/store.mjs';
import { createWindow, settle } from './_window.ts';
import type * as Fake from 'happy-dom';

type GenericRecord = Record<string, unknown>;

const sourceRoot = new URL(Deno.args[0] ?? '../', import.meta.url);
const read = (path: string) => Deno.readTextFileSync(new URL(path, sourceRoot));
const frameSource = read('src/chatframe.js');
const NONCE = 'fixture-tab-nonce';

/** Production modules evaluated together so their own DOM code drives the page. */
const PRODUCTION = [
	'src/modules/utils.mjs',
	'src/modules/dom_utils.mjs',
	'src/modules/dom_measurer.mjs',
	'src/modules/chat_layout.mjs',
	'src/modules/chat_layer.mjs',
	'src/modules/chat_contextmenu.mjs',
	'src/modules/chat_controller.mjs',
	'src/modules/main.mjs',
].map(read);

/**
 * Wire imports to the fixture's realm without changing the production logic.
 */
function loadModules(sources: string[], bindings: GenericRecord) {
	const script = sources.map(source => source.replace(/^import .*;?\r?\n/gm, '').replace(/^export /gm, '')).join('\n');
	return new Function(...Object.keys(bindings), script + '\nreturn { initialize, state };')(...Object.values(bindings));
}

/**
 * Opens a watch page with a real player DOM, its controller running the production
 * modules against it, and returns the handles the tests drive.
 */
async function pageFixture({ live = false, mode = 0 } = {}) {
	const self = createWindow();
	/** Chat frame windows opened lazily by `frame()`, closed when the page is disposed. */
	const frameWindows: (Fake.Window & AsyncDisposable)[] = [];
	const chatPath = live ? '/live_chat' : '/live_chat_replay';
	const document = self.document;
	document.body.innerHTML = `\
<ytd-app>
	<ytd-watch-flexy><ytd-player><div id="movie_player">
		<video></video>
		<div class="ytp-settings-menu"><div class="ytp-panel-menu"></div></div>
	</div></ytd-player></ytd-watch-flexy>
	<h1 class="ytd-watch-metadata">Live title</h1>
</ytd-app>`;
	const player = document.querySelector('ytd-app');
	const video = document.querySelector('#movie_player video');

	const logs = [] as unknown[][];
	/** Nodes the production MutationObservers start observing, to count listening starts. */
	const observed = [] as unknown[];

	// The store persists through the extension storage API, so a fresh page starts
	// from a fresh payload carrying only the fetching mode under test.
	const stored: GenericRecord = { others: { mode_livestream: mode, mode_replay: mode } };
	const browser = {
		runtime: {
			getURL: (path: string) => path,
			getManifest: () => ({ name: 'Fixture' }),
			/**
			 * Mirrors the background's replies: injection messages resolve to
			 * `Scripting.InjectionResult[]` (see types/messaging.d.ts), so an empty
			 * array is a successful injection. Returning undefined here would make
			 * initialize() bail into its setup-failure branch and never register the
			 * navigate-start listener that starts the regression depends on.
			 */
			async sendMessage(message: { fire?: string, injection?: string }) {
				if (message.injection) return [];
				if (message.fire !== 'getNonce') return;
				if (nextNonce) {
					const pending = nextNonce;
					nextNonce = null;
					return await pending.promise;
				}
				return NONCE;
			},
		},
		storage: {
			local: {
				get: async () => structuredClone(stored),
				set: async (items: GenericRecord) => Object.assign(stored, structuredClone(items)),
				// Only the loaded config is reset between pages; the seeded payload holds
				// the fetching mode the fixture is built for.
				clear: async () => {},
			},
		},
		i18n: {
			getMessage: (key: string) => key,
		},
	};
	// The store module resolves the extension APIs from the ambient scope.
	Reflect.set(globalThis, 'browser', browser);
	await store.reset();
	await store.load();

	const account = Promise.withResolvers();
	let nextNonce: PromiseWithResolvers<string> | null = null;

	// Serves the extension's own templates and the account page the controller reads.
	const fetch = (url: string) => {
		const template = /^(?:\.\.\/)+templates\/([\w-]+\.html)$/.exec(url);
		if (template) return Promise.resolve({ text: async () => read(`src/templates/${template[1]}`) });
		if (url === '/account_advanced') return account.promise;
		throw new Error(`Unexpected fetch: ${url}.`);
	};

	// A real parser has already moved a template's leading metadata into `head`,
	// while happy-dom leaves it as the first `body` children, which is what the
	// controller's `doc.body.children` destructuring then reads.
	const HEAD_ONLY = ['TITLE', 'META', 'LINK', 'STYLE', 'BASE'];
	class DOMParser extends self.DOMParser {
		override parseFromString(string: string, type: string) {
			const doc = super.parseFromString(string, type);
			while (HEAD_ONLY.includes(doc.body.firstElementChild?.tagName ?? '')) {
				doc.head.append(doc.body.firstElementChild);
			}
			return doc;
		}
	}

	const log = (level: string) => (...args: unknown[]) => {
		logs.push([level, ...args]);
	};
	const logger = {
		debug: log('debug'),
		info: log('info'),
		warn: log('warn'),
		error: log('error'),
	};

	// Rendering a chat message belongs to chat_message.mjs and is not what these
	// regressions pin down, so a bare message element stands in for the real one
	// while the controller's own filtering, layout and layer insertion stay real.
	const renderChatItem = async (item: { id: string }) => {
		const el = document.createElement('div');
		el.id = item.id;
		el.className = 'normal';
		el.dataset.authorId = 'UCfixture000000000000000000';
		return el;
	};

	const bindings = {
		self, document,
		top: self,
		browser,
		store,
		s: store,
		DEFAULT_LINE_HEIGHT,
		logger,
		Event: self.Event,
		EventTarget: self.EventTarget,
		CustomEvent: self.CustomEvent,
		DOMException: self.DOMException,
		AbortController: self.AbortController,
		HTMLElement: self.HTMLElement,
		DOMParser,
		ResizeObserver: self.ResizeObserver,
		getComputedStyle: self.getComputedStyle.bind(self),
		fetch,
		// happy-dom's own node and init types differ from lib.dom, so only the runtime
		// class has to come from the window realm; the counted targets answer to it.
		MutationObserver: class extends self.MutationObserver {
			override observe(target: Fake.Node, options: MutationObserverInit) {
				observed.push(target);
				super.observe(target, options);
			}
		},
		LiveChatPanel: class {
			element: Fake.HTMLElement;
			form: Fake.HTMLFormElement | null;
			constructor() {
				this.element = document.createElement('div');
				this.element.id = 'yt-lcf-panel';
				this.element.className = 'ytp-sfn';
				this.element.hidden = true;
				this.form = null;
			}
			async createForm() {}
		},
		WrapStyleDefinitions: [],
		LiveChatItemFactory: class { async load() {} },
		EmojiModeEnum: Object.freeze({ NONE: 0, NORMAL: 1, TRANSLATED: 2 }),
		renderChatItem,
		updateMutedWordsList() {},
		updateTlExclusionList() {},
		ReplayActionBuffer: class {
			size = 0;
			clear() {}
			update() {}
			pushActions() {}
		},
		getLiveChatActionsAsyncIterable: async function* () { yield []; },
		getReplayChatActionsAsyncIterable: async function* () { yield []; },
		// The independent mode's seek timer and the chat frame's retry timer are both
		// outside these regressions, so the page's own timers stay inert.
		setTimeout() {},
		setInterval() {},
		clearInterval() {},
	};
	const { initialize, state } = loadModules(PRODUCTION, bindings);

	function detail(): import('../src/modules/main.mjs').NavigateFinishEventDetail {
		return {
			pageType: 'watch',
			response: {
				page: 'watch',
				playerResponse: {
					// A real playerResponse only carries the stream properties on a live video.
					videoDetails: {
						videoId: 'fixture', title: 'Fixture', isLive: live,
						...(live ? {
							isLiveContent: true,
							isLowLatencyLiveStream: false,
							latencyClass: 'MDE_STREAM_OPTIMIZATIONS_RENDERER_LATENCY_NORMAL',
						} : {}),
					},
				},
				response: {
					contents: {
						twoColumnWatchNextResults: {
							conversationBar: {
								liveChatRenderer: {
									continuations: [{ reloadContinuationData: { continuation: 'fixture' } }]
								},
							},
						},
					},
				},
			},
		};
	}
	const start = () => initialize({ target: player, detail: detail() });
	const finishAccount = (fail = false) => fail
		? account.reject(new TypeError('Failed to fetch'))
		: account.resolve({ text: async () => '' });

	return {
		// Disposing the page closes the watch page plus every chat frame it opened.
		async [Symbol.asyncDispose]() {
			await self.happyDOM.close();
			for (const win of frameWindows) await win.happyDOM.close();
		},
		self,
		document,
		player,
		video,
		logs,
		start,
		finishAccount,
		get controller() {
			return state.controller;
		},
		async ready() {
			const startup = start();
			finishAccount();
			await startup;
			await settle();
		},
		get listening() {
			return state.controller?.listening ?? false;
		},
		get disabled() {
			return document.getElementById('yt-lcf-cb')?.getAttribute('aria-disabled');
		},
		/** How many times a controller started observing the video element. */
		get listenCalls() {
			return observed.filter(target => target === video).length;
		},
		/** Messages the controller laid out on the layer, in insertion order. */
		get processed() {
			const root = state.controller?.layer.root;
			return root ? [...root.querySelectorAll('[data-line]')].map(el => el.id) : [];
		},
		holdNextNonce() {
			const pending = Promise.withResolvers<string>();
			nextNonce = pending;
			return () => pending.resolve(NONCE);
		},
		dispatchStart: (type: string) => document.dispatchEvent(new self.CustomEvent(type, { cancelable: true })),
		navigateStart: () => self.dispatchEvent(new self.Event('yt-navigate-start')),
		async navigateFinish() {
			self.dispatchEvent(new self.CustomEvent('yt-navigate-finish', { detail: detail() }));
			await settle();
		},
		/** Runs the chat frame script in a fresh frame window and returns its retry handles. */
		async frame() {
			// Each frame is a new document: a reopened chat frame replaces, rather than
			// joins, the actions its predecessor would have forwarded.
			const frameWindow = createWindow(`https://www.youtube.com${chatPath}`);
			frameWindows.push(frameWindow);
			const frameBrowser = { ...browser, runtime: { ...browser.runtime, sendMessage: async () => NONCE } };
			const pending = new Map<number, () => unknown>();
			let timerId = 0;
			const frameBindings = {
				document: frameWindow.document, top: self, chrome: frameBrowser, browser: frameBrowser,
				globalThis: { browser: frameBrowser },
				CustomEvent: frameWindow.CustomEvent, DOMException: frameWindow.DOMException,
				location: frameWindow.location,
				importModule: async (path: string) => path.includes('store') ? { store } : { logger },
				setTimeout(fn: () => unknown) {
					const id = ++timerId;
					pending.set(id, fn);
					return id;
				},
			};
			new Function(...Object.keys(frameBindings), frameSource.replace(/\bimport\(/g, 'importModule('))(...Object.values(frameBindings));
			await settle();
			return {
				get pending() { return pending.size; },
				async tick() {
					const callbacks = [...pending.values()];
					pending.clear();
					for (const callback of callbacks) callback();
					await settle();
				},
				async action(id: string) {
					frameWindow.document.dispatchEvent(new frameWindow.CustomEvent('yt-action', {
						detail: {
							actionName: 'yt-live-chat-actions',
							args: [ [ {
								addChatItemAction: {
									item: {
										id,
										idGenerator: 'fixture',
										liveChatTextMessageRenderer: {
											id,
											message: { runs: [{ text: id }] }
										},
									},
								},
							} ] ],
					} }));
					await settle();
				},
			};
		},
	};
}

/**
 * Captures the ambient `browser` global so a fixture's own stub can stand in for it,
 * restoring the real value on disposal.
 */
function pinnedBrowser(): Disposable {
	const previous = Reflect.get(globalThis, 'browser');
	return {
		[Symbol.dispose]() {
			if (previous === undefined) Reflect.deleteProperty(globalThis, 'browser');
			else Reflect.set(globalThis, 'browser', previous);
		},
	};
}

for (const live of [false, true]) {
	for (const fail of [false, true]) {
		Deno.test(`early ${live ? 'live' : 'replay'} frame retries after account fetch ${fail ? 'rejects' : 'resolves'}`, async () => {
			using _browser = pinnedBrowser();
			await using page = await pageFixture({ live });
			const startup = page.start();
			const frame = await page.frame();
			assert(page.document.getElementById('yt-lcf-layer'), 'Layer exists while start() awaits the account fetch.');
			await frame.tick();
			assertEquals(frame.pending, 1, 'An unacknowledged event must be retried.');
			assertEquals(page.listening, false);
			page.finishAccount(fail);
			await startup;
			await settle();
			assertEquals(page.disabled, 'true');
			await frame.tick();
			assertEquals(frame.pending, 0);
			assertEquals(page.listening, true);
			assertEquals(page.disabled, 'false');
			assertEquals(page.listenCalls, 1);
			await frame.action('initial batch');
			await frame.action('next batch');
			assertEquals(page.processed, ['next batch']);
		});
	}
}

Deno.test('a late frame starts once and reopening preserves first-batch skipping', async () => {
	using _browser = pinnedBrowser();
	await using page = await pageFixture();
	await page.ready();
	const first = await page.frame();
	await first.tick();
	assertEquals(page.listenCalls, 1);
	await first.action('initial history');
	await first.action('before reopen');
	const reopened = await page.frame();
	await reopened.tick();
	assertEquals(reopened.pending, 0);
	assertEquals(page.listenCalls, 2);
	await reopened.action('reopened history');
	await reopened.action('after reopen');
	assertEquals(page.processed, ['before reopen', 'after reopen']);
});

Deno.test('SPA navigation removes old handshake and unused first-action listeners', async () => {
	using _browser = pinnedBrowser();
	await using page = await pageFixture();
	await page.ready();
	const oldFrame = await page.frame();
	await oldFrame.tick();
	page.navigateStart(); // No action arrived before leaving the old video.
	const nextFrame = await page.frame();
	await nextFrame.tick();
	assertEquals(nextFrame.pending, 1, 'The old page must not acknowledge a new frame.');
	assertEquals(page.listening, false);
	await page.navigateFinish();
	await nextFrame.tick();
	assertEquals(nextFrame.pending, 0);
	assertEquals(page.listenCalls, 2);
	await nextFrame.action('new history');
	await nextFrame.action('new message');
	assertEquals(page.processed, ['new message']);
});

Deno.test('a nonce response arriving after navigation cannot install a stale receiver', async () => {
	using _browser = pinnedBrowser();
	await using page = await pageFixture();
	await page.ready();
	page.navigateStart();
	const releaseNonce = page.holdNextNonce();
	await page.navigateFinish();
	page.navigateStart();
	releaseNonce();
	await settle();
	const frame = await page.frame();
	await frame.tick();
	assertEquals(frame.pending, 1);
	assertEquals(page.listening, false);
	await page.navigateFinish();
	await frame.tick();
	assertEquals(frame.pending, 0);
	assertEquals(page.listenCalls, 1);
	await frame.action('initial history');
	await frame.action('current message');
	assertEquals(page.processed, ['current message']);
});

Deno.test('dependent mode without its nonce-scoped frame keeps the switch disabled', async () => {
	using _browser = pinnedBrowser();
	await using page = await pageFixture();
	await page.ready();
	for (const type of ['ytlcf-start', 'ytlcf-start:wrong-nonce']) {
		assertEquals(page.dispatchStart(type), true);
	}
	assertEquals(page.disabled, 'true');
	assertEquals(page.listening, false);
	assertEquals(page.listenCalls, 0);
});

for (const live of [false, true]) {
	Deno.test('independent ' + (live ? 'live' : 'replay') + ' starts without the frame handshake', async () => {
		using _browser = pinnedBrowser();
		await using page = await pageFixture({ live, mode: 1 });
		await page.ready();
		const frame = await page.frame();
		assertEquals(frame.pending, 0);
		assertEquals(page.listening, true);
		assertEquals(page.disabled, 'false');
		assertEquals(page.listenCalls, 1);
		await frame.action('must not forward independent-mode frame actions');
		await frame.action('nor forward a second independent-mode frame action');
		assertEquals(page.processed, []);
	});
}

Deno.test('unacknowledged startup retains the existing bounded retry policy', async () => {
	using _browser = pinnedBrowser();
	await using page = await pageFixture();
	const startup = page.start();
	const frame = await page.frame();
	assert(page.document.getElementById('yt-lcf-layer'));
	for (let i = 0; i < 40; i++) await frame.tick();
	assertEquals(frame.pending, 0);
	assertEquals(page.listening, false);
	assertEquals(page.logs.filter(entry => entry[0] === 'error').length, 1);
	page.finishAccount();
	await startup;
});
