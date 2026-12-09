// The layout fixtures replace the measurement adapter, so the real one is only ever
// run here. This is the only test that may model layout results on DOM nodes, since
// reading them is what's under test.
import './_globals.ts';

import { assert, assertEquals, assertThrows } from '@std/assert';
import { LiveChatLayoutCache } from '../src/modules/chat_layout.mjs';
import { DOMMeasurer } from '../src/modules/dom_measurer.mjs';
import { createWindow } from './_window.ts';

Deno.test('box reports the padding box the element measures itself at', async () => {
	await using window = createWindow();
	const { document } = window;
	const el = document.createElement('div');
	document.body.append(el);
	// happy-dom performs no layout, so the layout results are supplied on the node.
	Object.defineProperties(el, {
		clientWidth: { configurable: true, get: () => 640 },
		clientHeight: { configurable: true, get: () => 360 },
		clientLeft: { configurable: true, get: () => 0 },
		clientTop: { configurable: true, get: () => 0 },
	});
	assertEquals(DOMMeasurer.box(el as unknown as Element), { width: 640, height: 360, x: 0, y: 0 });
});

Deno.test('rect hands back the element border box as a DOMRect the layout can move', async () => {
	await using window = createWindow();
	const { document } = window;
	const el = document.createElement('div');
	document.body.append(el);
	Object.defineProperty(el, 'getBoundingClientRect', {
		configurable: true,
		value: () => new DOMRect(20, 30, 640, 360),
	});
	const rect = DOMMeasurer.rect(el as unknown as Element);
	assertEquals(
		[rect.left, rect.top, rect.width, rect.height],
		[20, 30, 640, 360],
	);
	// ChatLayoutInfo.moveTo() shifts a candidate's position by writing `y`, which only
	// keeps `top`/`bottom` in sync on a real DOMRect.
	rect.y = 130;
	assertEquals([rect.top, rect.bottom], [130, 490]);
});

Deno.test('style resolves against the cascade of the document that owns the element', async () => {
	// The page window's own sheet deliberately disagrees with the other window's, so
	// the size below can only come from the element's own realm.
	await using page = createWindow();
	const pageStyle = page.document.createElement('style');
	pageStyle.textContent = 'p { font-size: 11px }';
	page.document.head.append(pageStyle);

	await using other = createWindow();
	const otherStyle = other.document.createElement('style');
	otherStyle.textContent = 'p { font-size: 20px }';
	other.document.head.append(otherStyle);
	const el = other.document.createElement('p');
	other.document.body.append(el);

	assertEquals(DOMMeasurer.style(el as unknown as Element).fontSize, '20px');
});

Deno.test('style of an element without a browsing context is refused', async () => {
	await using window = createWindow();
	const { document } = window;
	// A detached template document has no window to resolve style against,
	// so reading it would silently hand the layout an unusable style.
	const orphanDoc = document.implementation.createHTMLDocument();
	const orphanEl = orphanDoc.createElement('div');
	const thrown = assertThrows(
		() => DOMMeasurer.style(orphanEl as unknown as Element),
		TypeError,
	);
	assert(thrown.message.includes('browsing context'));
});

Deno.test('the layout cache measures with the real adapter unless another is given', async () => {
	await using window = createWindow();
	const { document } = window;
	const host = document.createElement('div');
	const root = host.attachShadow({ mode: 'closed' });
	assertEquals(new LiveChatLayoutCache(root as unknown as ShadowRoot).measurer, DOMMeasurer);
});
