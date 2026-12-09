import './_globals.ts';

import { assertEquals } from '@std/assert';
import { createWindow, settle } from './_window.ts';
import type * as Fake from 'happy-dom';

const sourceRoot = new URL(Deno.args[0] ?? '../', import.meta.url);
const source = Deno.readTextFileSync(
	new URL('src/modules/chat_layer.mjs', sourceRoot),
).replace(/^import .*;?\r?\n/gm, '').replace(/^export /gm, '');

/**
 * Builds a layer against a real happy-dom document.
 *
 * The production source is evaluated with the window's own classes injected,
 * because `removed instanceof HTMLElement` must compare against the realm that
 * created the nodes. Only the resize callback is captured by a stub, since a
 * real ResizeObserver never fires without a layout engine; the layer's size
 * comes from a `Measurer` model the test sets directly.
 */
async function fixture({
	relayout = true,
	height = 100,
	width = 640,
} = {}) {
	const window = createWindow();
	const document = window.document;
	document.body.innerHTML = `<div id="movie_player"><video></video></div>`;

	let resize = () => {};
	const layouts = new Map<Fake.HTMLElement, string>();
	const hostBox = { width, height };
	const layerBox = (el: Fake.Element) => (el === layer.element ? hostBox : { width: 0, height: 0 });
	/** A model of the live measurer for a layer that no headless DOM can size itself. */
	const measurer = {
		box: layerBox,
		rect: (el: Fake.Element) => {
			const { width, height } = layerBox(el);
			return new window.DOMRect(0, 0, width, height);
		},
		style: (el: Fake.Element) => window.getComputedStyle(el),
	};
	/** Mirrors the store's proxies, where `s.styles` and `s.others` alias `s.data`. */
	const settings = {
		data: {
			styles: { animation_duration: '8s', line_height: '1', font_size: '10px' },
			others: { px_per_sec: 0, number_of_lines: 0, type_of_lines: 0 },
		},
	};
	Object.assign(settings, settings.data);
	const controller = {
		panel: { form: null },
		layoutCache: {
			clear: () => layouts.clear(),
			delete(element: Fake.HTMLElement) {
				return layouts.delete(element);
			},
			resized: [] as number[],
			resize(lanes: number) {
				this.resized.push(lanes);
			},
		},
	};
	const Layer = new Function(
		'HTMLElement',
		'document',
		'browser',
		's',
		'DEFAULT_LINE_HEIGHT',
		'DOMMeasurer',
		'ResizeObserver',
		'MutationObserver',
		source + '\nreturn LiveChatLayer;',
	)(
		window.HTMLElement,
		document,
		{ runtime: { getURL: (path: string) => path } },
		settings,
		1.4,
		measurer,
		class {
			constructor(callback: () => void) {
				resize = callback;
			}
			observe() {}
		},
		window.MutationObserver,
	);

	const layer = new Layer(controller);
	document.getElementById('movie_player')?.append(layer.element);
	await settle();
	controller.layoutCache.clear();

	return {
		// Disposing the fixture aborts the window the layer's DOM comes from.
		[Symbol.asyncDispose]: () => window.happyDOM.close(),
		layer,
		layouts,
		resize,
		settings,
		hostBox,
		controller,
		resizeTo(width: number, height: number) {
			hostBox.width = width;
			hostBox.height = height;
			resize();
		},
		async add(id: string) {
			const node = document.createElement('div');
			node.id = id;
			layer.root.append(node);
			if (relayout) layouts.set(node, id);
			await settle();
			return node;
		},
		/** IDs of the messages currently in the layer, in insertion order. */
		messages: () => [...layer.root.children].slice(3).map(node => node.id),
	};
}

Deno.test('clear releases cached DOM references synchronously and retains styles', async () => {
	await using f = await fixture();
	await f.add('a');
	await f.add('b');
	assertEquals(f.layer.clear(), f.layer);
	assertEquals(f.layouts.size, 0);
	assertEquals(f.layer.count, 0);
	assertEquals(f.layer.root.childElementCount, 3);
	await settle();
});

Deno.test('limit evicts oldest messages and their cached references', async () => {
	await using f = await fixture();
	f.layer.limit = 2;
	await f.add('oldest');
	await f.add('second');
	await f.add('newest');
	assertEquals(f.messages(), ['second', 'newest']);
	assertEquals([...f.layouts.keys()].map(node => node.id), [
		'second',
		'newest',
	]);
});

Deno.test('arbitrary removal and replacement release the removed element only', async () => {
	await using f = await fixture();
	(await f.add('removed')).remove();
	const replaced = await f.add('replaced');
	replaced.remove();
	await f.add('replacement');
	assertEquals([...f.layouts.keys()].map(node => node.id), ['replacement']);
});

Deno.test('remove and reappend preserves the same cached element', async () => {
	await using f = await fixture();
	const node = await f.add('same');
	node.remove();
	f.layer.root.append(node);
	await settle();
	assertEquals(f.layouts.get(node), 'same');
});

Deno.test('old same-ID removal does not delete a newly laid out replacement', async () => {
	await using f = await fixture();
	(await f.add('same')).remove();
	const replacement = await f.add('same');
	assertEquals(f.layouts.get(replacement), 'same');
});

Deno.test('hide and resize release messages and cache through clear', async () => {
	await using f = await fixture();
	await f.add('hidden');
	f.layer.hide();
	assertEquals(f.layouts.size, 0);
	assertEquals(f.layer.count, 0);
	assertEquals(f.layer.element.hidden, true);
	await f.add('resized');
	f.resize();
	assertEquals(f.layouts.size, 0);
	assertEquals(f.layer.count, 0);
	await settle();
});

Deno.test('same-ID replacement without relayout releases the stale cache', async () => {
	await using f = await fixture({ relayout: false });
	const old = await f.add('same');
	await settle();
	f.layouts.set(old, 'same');
	const replacement = f.layer.root.ownerDocument.createElement('div');
	replacement.id = 'same';
	old.replaceWith(replacement);
	await settle();
	assertEquals(f.layouts.size, 0);
	assertEquals(f.layer.count, 1);
});

Deno.test('default limit remains unlimited', async () => {
	await using f = await fixture();
	for (let i = 0; i < 100; i++) await f.add(`${i}`);
	assertEquals(f.layer.count, 100);
	assertEquals(f.layouts.size, 100);
});

Deno.test('a resize clears the layer and refits its font size to the line count', async () => {
	await using f = await fixture({ height: 100 });
	await f.add('before-resize');
	f.settings.data.others.number_of_lines = 2;
	f.resizeTo(640, 100);
	assertEquals(
		f.layer.element.style.getPropertyValue('--yt-lcf-font-size'),
		'50px',
	);
	assertEquals(f.layer.count, 0);
	assertEquals(f.layouts.size, 0);
});

Deno.test('a resize derives the lane count from the font size', async () => {
	await using f = await fixture({ height: 100 });
	f.resizeTo(640, 100);
	assertEquals(
		f.layer.element.style.getPropertyValue('--yt-lcf-font-size'),
		'10px',
	);
	assertEquals(f.controller.layoutCache.resized, [10]);
});

Deno.test('a resize of an invisible layer changes nothing', async () => {
	await using f = await fixture({ height: 0 });
	f.resizeTo(640, 0);
	assertEquals(
		f.layer.element.style.getPropertyValue('--yt-lcf-font-size'),
		'',
	);
	assertEquals(f.controller.layoutCache.resized, []);
});

Deno.test('a resize converts the layer width into the animation duration', async () => {
	await using f = await fixture({ width: 640 });
	f.settings.data.others.px_per_sec = 64;
	f.resizeTo(640, 100);
	assertEquals(f.settings.data.styles.animation_duration, '10.0s');
	assertEquals(
		f.layer.element.style.getPropertyValue('--yt-lcf-animation-duration'),
		'10.0s',
	);
});
