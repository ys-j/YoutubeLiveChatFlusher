import './_globals.ts';

import { assertEquals } from '@std/assert';
import { FakeTime } from '@std/testing/time';
import { layoutChatItem } from '../src/modules/chat_layout.mjs';
import { layoutFixture, pinLayoutSettings } from './_layout_dom.ts';

/**
 * Exercises LiveChatLayoutCache's lane bookkeeping against a real shadow root,
 * with the lane ranges coming from real laid-out elements rather than records
 * assembled by hand. Disposing it closes the window, unwinds the fake clock and
 * restores the settings.
 */
function fixture(lanes = 4, height = 100) {
	const pinned = pinLayoutSettings();
	const f = layoutFixture({ lanes, height });
	const time = new FakeTime(1000);
	return {
		...f,
		async [Symbol.asyncDispose]() {
			await f[Symbol.asyncDispose]();
			time.restore();
			pinned[Symbol.dispose]();
		},
		layoutOf(el: HTMLElement) {
			layoutChatItem(el, f.cache);
			return f.cache.get(el)![0];
		},
	};
}

Deno.test('constructor allocates the requested number of lanes', async () => {
	await using f = fixture(3);
	assertEquals(f.cache.maps.length, 3);
	assertEquals(f.cache.get(f.message('missing')), undefined);
	assertEquals(f.cache.distinctSize, 0);
});

Deno.test('set places a layout across its lane range and get returns it', async () => {
	await using f = fixture(4);
	const target = f.message('msg-1', { height: 20 }); // occupies lanes 0 and 1
	const layout = f.layoutOf(target);
	assertEquals(f.cache.get(target as unknown as HTMLElement), [layout, layout]);
	assertEquals([layout.lineStart, layout.lineEnd], [0, 2]);
});

Deno.test('set with an empty lane range stores nothing', async () => {
	await using f = fixture(4);
	// A zero-height box resolves to an empty lane range, which stores nothing.
	const target = f.message('empty', { height: 0 });
	layoutChatItem(target, f.cache);
	assertEquals(f.cache.get(target), undefined);
	assertEquals(f.cache.distinctSize, 0);
});

Deno.test('set with a lane range larger than the map is clamped', async () => {
	await using f = fixture(2);
	const target = f.message('wide', { height: 90 }); // spans nine lanes, stored in two
	const layout = f.layoutOf(target);
	assertEquals(layout.lineEnd, 9);
	assertEquals(f.cache.get(target), [layout, layout]);
});

Deno.test('distinctSize counts distinct layouts across lanes', async () => {
	await using f = fixture(4);
	assertEquals(f.cache.distinctSize, 0);

	f.layoutOf(f.message('a')); // one lane
	f.layoutOf(f.message('b')); // another lane
	assertEquals(f.cache.distinctSize, 2);

	f.layoutOf(f.message('c', { height: 20 })); // spans two lanes but counts once
	assertEquals(f.cache.distinctSize, 3);
});

Deno.test('delete removes a layout from every lane it occupies', async () => {
	await using f = fixture(4);
	const target = f.message('msg-1', { height: 20 });
	f.layoutOf(target);

	assertEquals(f.cache.delete(target), [true, true, false, false]);
	assertEquals(f.cache.get(target), undefined);
	assertEquals(f.cache.distinctSize, 0);
});

Deno.test('delete of an absent element returns all-false per lane', async () => {
	await using f = fixture(3);
	assertEquals(f.cache.delete(f.message('nope')), [false, false, false]);
});

Deno.test('a removed same-id element cannot delete the replacement layout', async () => {
	await using f = fixture(4);
	const old = f.message('msg-1');
	f.layoutOf(old);
	const replacement = f.message('msg-1');
	const layout = f.layoutOf(replacement);
	assertEquals([layout.lineStart, layout.lineEnd], [1, 2]);

	assertEquals(f.cache.delete(old).some(Boolean), true);
	assertEquals(f.cache.delete(old), [false, false, false, false]);
	assertEquals(f.cache.get(replacement), [layout]);
	assertEquals(f.cache.distinctSize, 1);
});

Deno.test('clear empties every lane', async () => {
	await using f = fixture(4);
	const a = f.message('a');
	const b = f.message('b');
	f.layoutOf(a);
	f.layoutOf(b);
	assertEquals(f.cache.distinctSize, 2);

	f.cache.clear();
	assertEquals(f.cache.distinctSize, 0);
	assertEquals(f.cache.delete(a), [false, false, false, false]);
});

Deno.test('resize grows and shrinks the lane count', async () => {
	await using f = fixture(2);
	const target = f.message('a', { height: 20 }); // spans lanes 0 and 1
	f.layoutOf(target);

	f.cache.resize(4); // add lanes
	assertEquals(f.cache.distinctSize, 1);
	assertEquals(f.cache.maps.length, 4);

	f.cache.resize(1); // truncate to a single lane (lane 1 dropped)
	assertEquals(f.cache.distinctSize, 1);
	assertEquals(f.cache.get(target)?.length, 1);
});
