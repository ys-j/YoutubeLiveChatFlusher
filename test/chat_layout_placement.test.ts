import './_globals.ts';

import { assertEquals, assertAlmostEquals } from '@std/assert';
import { stub } from '@std/testing/mock';
import { FakeTime } from '@std/testing/time';
import { layoutChatItem } from '../src/modules/chat_layout.mjs';
import { store } from '../src/modules/store.mjs';
import { layoutFixture, pinLayoutSettings } from './_layout_dom.ts';

import type * as Fake from 'happy-dom';
import type { LiveChatLayoutCache, ChatLayoutInfo } from '../src/modules/chat_layout.mjs';
import type { MessageOptions, FixtureOptions, Reads } from './_layout_dom.ts';

let cache: LiveChatLayoutCache;
let message: (id: string, options?: MessageOptions) => HTMLElement;
let laidOut: (el: HTMLElement) => ChatLayoutInfo[];
let readsOf: (el: HTMLElement) => Reads;
let rectOf: (el: HTMLElement) => DOMRect;
let setHostBox: (width: number, height: number) => void;

/**
 * Opens a fixture and points the module bindings at it. Fixtures nest, so a test
 * can reopen one with different geometry while the outer fixture stays available.
 * Settings are pinned by {@link test} rather than here, so a case can adjust them
 * and only then build the fixture that reads them.
 */
function open(options: FixtureOptions = {}): AsyncDisposable {
	const previous = { cache, message, laidOut, readsOf, rectOf, setHostBox };
	const f = layoutFixture(options);
	cache = f.cache;
	message = f.message;
	setHostBox = f.setHostBox;
	readsOf = el => {
		const reads = f.reads(el);
		if (!reads) throw new Error(`No read counts for ${el.id}.`);
		return reads;
	};
	rectOf = el => f.measurer.rect(el as unknown as Fake.HTMLElement);
	laidOut = el => {
		const layouts = f.cache.get(el);
		if (!layouts) throw new Error(`No layout stored for ${el.id}.`);
		return layouts;
	};
	return {
		[Symbol.asyncDispose]: async () => {
			await f[Symbol.asyncDispose]();
			({ cache, message, laidOut, readsOf, rectOf, setHostBox } = previous);
		},
	};
}

/**
 * Declares a test whose clock and randomness are pinned, so the layout's collision
 * math and read counts stay deterministic. Each resource is bound with `await using`,
 * so it unwinds in reverse order whether the case passes or throws, and a window's
 * async teardown finishes before the test ends. The settings are pinned before the
 * fixture opens, because the fixture reads them.
 */
function test(name: string, run: () => void | Promise<void>, options: FixtureOptions = {}) {
	Deno.test(name, async () => {
		await using _pinned = pinLayoutSettings();
		await using _time = new FakeTime(1000);
		await using _random = stub(Math, 'random', () => 0);
		await using _fixture = open(options);
		await run();
	});
}

test('stock dense placement measures once regardless of candidate count', () => {
	const target = message('target');
	for (let i = 0; i < 9; i++) layoutChatItem(message(`preceding-${i}`), cache);
	layoutChatItem(target, cache);
	assertEquals(target.getAttribute('data-line'), '9');
	assertEquals(target.style.top, '9em');
	assertEquals(readsOf(target), { box: 2, rect: 1, style: 1 });
});

for (let direction = 0; direction < 4; direction++) {
	test(`numeric rectangles match final placement in direction ${direction}`, () => {
		store.data.others.direction = direction;
		const target = message('target');
		layoutChatItem(message('first'), cache);
		layoutChatItem(target, cache);
		const result = laidOut(target)[0];
		const actual = rectOf(target);
		assertEquals(target.getAttribute('data-line'), '1');
		assertAlmostEquals(result.top, actual.top);
		assertAlmostEquals(result.bottom, actual.bottom);
		assertAlmostEquals(result.getLeft(direction & 2 ? -1 : 1), actual.left);
	});
}

test('wrap dimensions and animation distance use the finalized size', () => {
	const target = message('wrapped', { width: 120, height: 10, wrappedWidth: 80, wrappedHeight: 30 });
	layoutChatItem(target, cache);
	assertEquals(target.classList.contains('wrap'), true);
	assertEquals(target.style.getPropertyValue('--yt-lcf-translate-x'), '-180px');
	assertEquals(laidOut(target)[0].height, 30);
	assertEquals(laidOut(target).length, 3);
});

test('a tall bottom-up message cannot enclose a preceding shorter message', () => {
	store.data.others.direction = 1;
	const short = message('short');
	layoutChatItem(short, cache);
	const target = message('tall', { height: 20 });
	layoutChatItem(target, cache);
	assertEquals(target.getAttribute('data-line'), '1');
	assertEquals(laidOut(target)[0].isCollidable(laidOut(short)[0]), false);
});

test('bottom-up candidates stop at the upper host boundary', async () => {
	store.data.others.direction = 1;
	{
		await using _fixture = open({ height: 25 });
		layoutChatItem(message('first'), cache);
		layoutChatItem(message('second'), cache);
		const target = message('third');
		layoutChatItem(target, cache);
		assertEquals(target.classList.contains('overlap'), true);
		assertEquals(target.getAttribute('data-line'), '0');
		assertEquals(
			laidOut(target)[0].isOverflow(rectOf(cache.dom.host as HTMLElement)),
			false,
		);
	}
});

test('subpixel rectangle rounding at the bottom edge keeps the first lane usable', () => {
	store.data.others.direction = 1;
	const target = message('rounded', { rectOffset: .000041961669921875 });
	layoutChatItem(target, cache);
	assertEquals(target.classList.contains('overlap'), false);
	assertEquals(target.style.bottom, '0em');
	const layout = laidOut(target)[0];
	assertEquals(layout.isOverflow({ top: 30, height: 100 }), false);
	assertEquals(layout.isOverflow({ top: 30, height: 99.98 }), true);
	assertEquals(layout.isOverflow({ top: layout.top + .00004, height: 100 }), false);
	assertEquals(layout.isOverflow({ top: layout.top + .02, height: 100 }), true);
});

test('dense overlap caches its final half-lane rectangle and both occupied lanes', async () => {
	store.data.others.overlapping = 3;
	{
		await using _fixture = open({ lanes: 2, height: 20 });
		layoutChatItem(message('first'), cache);
		layoutChatItem(message('second'), cache);
		const target = message('overlap');
		layoutChatItem(target, cache);
		assertEquals(target.style.top, '0.5em');
		assertEquals(target.getAttribute('data-line'), '0');
		assertEquals(laidOut(target).length, 2);
		assertEquals(laidOut(target)[0].top, rectOf(target).top);
		assertEquals(target.style.opacity, '0.6400000000000001');
		assertEquals(target.style.zIndex, '-2');
	}
});

test('random placement consumes remaining lanes with fixed-zero randomness', async () => {
	{
		await using _fixture = open({ lanes: 3 });
		for (let i = 0; i < 3; i++) layoutChatItem(message(`full-${i}`), cache);
		const target = message('random');
		layoutChatItem(target, cache, 'random');
		assertEquals(target.getAttribute('data-line'), '2');
		assertEquals(readsOf(target).rect, 1);
	}
});

test('random saturation retains a fitting lane instead of an overflowing one', async () => {
	store.data.others.direction = 1;
	{
		await using _fixture = open({ height: 25 });
		layoutChatItem(message('first'), cache);
		layoutChatItem(message('second'), cache);
		const target = message('random');
		layoutChatItem(target, cache, 'random');
		assertEquals(target.getAttribute('data-line'), '1');
		assertEquals(
			laidOut(target)[0].isOverflow(rectOf(cache.dom.host as HTMLElement)),
			false,
		);
	}
});

test('zero lanes are safe in dense and random modes', async () => {
	for (const mode of ['dense', 'random'] as const) {
		{
			await using _fixture = open({ lanes: 0 });
			const target = message(mode);
			assertEquals(layoutChatItem(target, cache, mode), mode);
			assertEquals(target.getAttribute('data-line'), '0');
			assertEquals(cache.get(target), undefined);
		}
	}
});

test('scaled host placement and speed stay in viewport coordinates', async () => {
	{
		await using _fixture = open({ scaleX: 1.5, scaleY: 2 });
		layoutChatItem(message('first'), cache);
		const target = message('scaled');
		layoutChatItem(target, cache);
		const layout = laidOut(target)[0];
		assertEquals(target.getAttribute('data-line'), '1');
		assertEquals(layout.top, rectOf(target).top);
		assertEquals(layout.height, 20);
		assertAlmostEquals(layout.speed, 120 * 1.5 / 8000);
		assertEquals(laidOut(target).length, 1);
	}
});

for (const measured of [false, true]) {
	for (const direction of [0, 1]) {
		for (const mode of ['dense', 'random'] as const) {
			test(`fractional host fills every lane (${measured ? 'measured' : 'numeric'}, direction ${direction}, ${mode})`, () => {
				store.data.styles.line_height = '1.4';
				store.data.styles.layer_css = measured ? 'color: white' : '';
				store.data.others.direction = direction;
				for (let line = 0; line < 8; line++) {
					const target = message(`fractional-${line}`, { fontSize: '32px', height: 44.80004 });
					layoutChatItem(target, cache, mode);
					assertEquals(target.getAttribute('data-line'), `${line}`);
					assertEquals(target.classList.contains('overlap'), false);
					assertEquals(laidOut(target).length, 1);
					assertAlmostEquals(laidOut(target)[0].top, rectOf(target).top);
					assertAlmostEquals(laidOut(target)[0].speed, (659 + 20) / 8000);
				}
			}, { lanes: 8, width: 659.011779785156, height: 370.6941223144531 });
		}
	}
}

for (const boxSizing of ['border-box', 'content-box'] as const) {
	test(`fractional scaled ${boxSizing} host excludes padding and borders from scale`, () => {
		for (let line = 0; line < 8; line++) {
			const target = message(`scaled-${line}`);
			layoutChatItem(target, cache);
			const layout = laidOut(target)[0];
			assertEquals(target.getAttribute('data-line'), `${line}`);
			assertEquals(laidOut(target).length, 1);
			assertAlmostEquals(layout.top, rectOf(target).top);
			assertAlmostEquals(layout.speed, (656 + 20) * 1.5 / 8000);
		}
	}, { lanes: 8, width: 659.011779785156, height: 370.6941223144531, scaleX: 1.5, scaleY: 2, padding: 3.25, border: 1.5, boxSizing });
}

test('subpixel tolerance still rejects a real vertical overlap', () => {
	const tall = message('tall', { height: 10.02 });
	layoutChatItem(tall, cache);
	const target = message('next');
	layoutChatItem(target, cache);
	assertEquals(target.getAttribute('data-line'), '2');
	assertEquals(laidOut(tall).length, 2);
});

test('positive subpixel height still occupies a lane', () => {
	const target = message('tiny', { height: .005 });
	layoutChatItem(target, cache);
	assertEquals(laidOut(target).length, 1);
});

test('custom CSS keeps measuring lane-dependent em positions', async () => {
	store.data.cssTexts[''] = '[data-line="1"] { font-size: 20px }';
	{
		await using _fixture = open();
		layoutChatItem(message('first'), cache);
		const target = message('custom');
		layoutChatItem(target, cache);
		assertEquals(target.style.top, '1em');
		assertEquals(laidOut(target)[0].top, rectOf(target).top);
		assertEquals(readsOf(target).style, 3);
	}
});

test('custom layer CSS measures the final overlap class and half-line position', async () => {
	store.data.styles.layer_css = 'transform: scale(1)';
	store.data.others.overlapping = 2;
	{
		await using _fixture = open({ lanes: 1, height: 10 });
		// Avoid the taller-than-host shortcut while still saturating the only lane.
		setHostBox(100, 20);
		layoutChatItem(message('first'), cache);
		const target = message('custom-overlap', { boxScale: 2 });
		layoutChatItem(target, cache);
		assertEquals(target.classList.contains('overlap'), true);
		assertEquals(target.style.top, '0.5em');
		assertEquals(laidOut(target)[0].top, rectOf(target).top);
		assertEquals(laidOut(target)[0].height, 20);
	}
});

test('element-keyed cache keeps a newer layout when the same id is replaced', () => {
	const old = message('same');
	layoutChatItem(old, cache);
	const replacement = message('same');
	layoutChatItem(replacement, cache);
	assertEquals(cache.delete(old).some(Boolean), true);
	assertEquals(cache.get(old), undefined);
	assertEquals(cache.delete(old).some(Boolean), false);
	assertEquals(laidOut(replacement).length, 1);
	assertEquals(cache.delete(replacement).some(Boolean), true);
	assertEquals(cache.get(replacement), undefined);
});
