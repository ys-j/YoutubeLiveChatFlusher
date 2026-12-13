import './_globals.ts';

import { assert, assertEquals, assertThrows } from '@std/assert';
import { clamp, getText, toPascalCase, getColorRGB, formatMilliseconds, getValueByJSONPointer, matchHotkey } from '../src/modules/utils.mjs';
import type { Runs } from '../types/ytlivechatrenderer.d.ts';

Deno.test('getText joins runs of text and emoji shortcuts', () => {
	const msg: Runs = {
		runs: [
			{ text: 'Hello' },
			{ emoji: { shortcuts: ['\u{1F44D}', 'like'] } },
			{ text: ' world' },
		],
	};
	assertEquals(getText(msg), 'Hello\u{1F44D} world');
});

Deno.test('getText falls back to emojiId when no shortcuts exist', () => {
	const msg: Runs = { runs: [{ emoji: { emojiId: 'EMOJI_9' } }] };
	assertEquals(getText(msg), 'EMOJI_9');
});

Deno.test('getText reads simpleText and rich content', () => {
	assertEquals(getText({ simpleText: 'plain' }), 'plain');
	assertEquals(getText({ content: 'rich text' }), 'rich text');
});

Deno.test('getText handles empty / missing input', () => {
	assertEquals(getText(undefined), '');
	assertEquals(getText(null), '');
	assertEquals(getText({ runs: [] }), '');
});

Deno.test('toPascalCase lowercases then capitalizes separator-delimited words', () => {
	assertEquals(toPascalCase('hello_world'), 'HelloWorld');
	assertEquals(toPascalCase('foo-bar-baz'), 'FooBarBaz');
	assertEquals(toPascalCase('a_b_c'), 'ABC');
	assertEquals(toPascalCase('font_size'), 'FontSize');
	assertEquals(toPascalCase('already_pascal_case'), 'AlreadyPascalCase');
	assertEquals(toPascalCase(''), '');
});

Deno.test('getColorRGB drops the alpha byte and returns [R, G, B]', () => {
	// 0xAARRGGBB with fully opaque alpha (0xFF)
	assertEquals(getColorRGB(0xff886644), [136, 102, 68]);
	assertEquals(getColorRGB(0xff00ff00), [0, 255, 0]);
	assertEquals(getColorRGB(0xffffffff), [255, 255, 255]);
});

Deno.test('formatMilliseconds renders h:mm:ss.fff', () => {
	assertEquals(formatMilliseconds(0), '00:00.000');
	assertEquals(formatMilliseconds(1234), '00:01.234');
	assertEquals(formatMilliseconds(3661000), '1:01:01.000');
	assertEquals(formatMilliseconds(3723456), '1:02:03.456');
});

Deno.test('formatMilliseconds omits the hours field when under an hour', () => {
	const s = formatMilliseconds(59999);
	assertEquals(s, '00:59.999');
	assert(!s.startsWith('1:')); // no spurious hours prefix
});

Deno.test('getValueByJSONPointer resolves nested paths and array indices', () => {
	const obj = { a: { b: [10, 20, 30] }, c: 1 };
	assertEquals(getValueByJSONPointer(obj, ''), obj);
	assertEquals(getValueByJSONPointer(obj, '/c'), 1);
	assertEquals(getValueByJSONPointer(obj, '/a/b/1'), 20);
	assertEquals(getValueByJSONPointer(obj, '/a/b'), [10, 20, 30]);
});

Deno.test('getValueByJSONPointer returns undefined for missing paths', () => {
	const obj = { a: { b: 1 } };
	assertEquals(getValueByJSONPointer(obj, '/x'), undefined);
	assertEquals(getValueByJSONPointer(obj, '/a/x'), undefined);
	assertEquals(getValueByJSONPointer(obj, '/a/b/9'), undefined);
});

Deno.test('getValueByJSONPointer decodes JSON Pointer escape sequences', () => {
	const obj = { '/b': 5, 'a~b': 7 };
	assertEquals(getValueByJSONPointer(obj, '/~1b'), 5); // ~1 -> /
	assertEquals(getValueByJSONPointer(obj, '/a~0b'), 7); // ~0 -> ~
});

Deno.test('getValueByJSONPointer throws for a pointer not starting with "/"', () => {
	const err = assertThrows(() => getValueByJSONPointer({ a: 1 }, 'a'), Error);
	assert(err.message.match(/must start with "\/"/i));
});

const keyEvent = (
	key: string,
	{ shiftKey = false, altKey = false } = {},
) => ({ key, shiftKey, altKey });

Deno.test('matchHotkey requires an exact case match when insensitive is off', () => {
	const hotkey = { key: 'a', alt: false, insensitive: false };
	assert(matchHotkey(keyEvent('a'), hotkey));
	// With Shift the key is treated as uppercase, so it no longer matches.
	assert(!matchHotkey(keyEvent('A', { shiftKey: true }), hotkey));
	// An uppercase configuration must be pressed with Shift.
	const upper = { key: 'A', alt: false, insensitive: false };
	assert(matchHotkey(keyEvent('A', { shiftKey: true }), upper));
	assert(!matchHotkey(keyEvent('a'), upper));
});

Deno.test('matchHotkey cancels CapsLock by the Shift state alone', () => {
	// CapsLock ON without Shift reports an uppercase key, yet must still match
	// a lowercase configuration because Shift was not held.
	assert(matchHotkey(keyEvent('A'), { key: 'a', alt: false, insensitive: false }));
	// CapsLock ON with Shift reports a lowercase key, yet must match the
	// uppercase configuration because Shift was held.
	assert(matchHotkey(keyEvent('a', { shiftKey: true }), { key: 'A', alt: false, insensitive: false }));
});

Deno.test('matchHotkey ignores case when insensitive is on', () => {
	const hotkey = { key: 'a', alt: false, insensitive: true };
	assert(matchHotkey(keyEvent('a'), hotkey));
	assert(matchHotkey(keyEvent('A'), hotkey));
	assert(matchHotkey(keyEvent('A', { shiftKey: true }), hotkey));
});

Deno.test('matchHotkey matches keys unaffected by case folding', () => {
	// Digits and symbols are common hotkeys and must not be dropped by the
	// case normalization.
	assert(matchHotkey(keyEvent('1'), { key: '1', alt: false, insensitive: false }));
	// A key with no upper/lowercase form matches whichever way it is pressed.
	assert(matchHotkey(keyEvent('1', { shiftKey: true }), { key: '1', alt: false, insensitive: false }));
	// A symbol that requires Shift on the physical layout is matched by its
	// reported key plus the Shift state.
	assert(matchHotkey(keyEvent('!', { shiftKey: true }), { key: '!', alt: false, insensitive: false }));
});

Deno.test('matchHotkey compares the Alt/Option modifier', () => {
	assert(matchHotkey(keyEvent('a', { altKey: true }), { key: 'a', alt: true, insensitive: false }));
	assert(!matchHotkey(keyEvent('a'), { key: 'a', alt: true, insensitive: false }));
	assert(matchHotkey(keyEvent('a'), { key: 'a', alt: false, insensitive: false }));
	assert(!matchHotkey(keyEvent('a', { altKey: true }), { key: 'a', alt: false, insensitive: false }));
});

Deno.test('matchHotkey never matches an unset key', () => {
	assert(!matchHotkey(keyEvent(''), { key: '', alt: false, insensitive: false }));
	assert(!matchHotkey(keyEvent('a'), { key: '', alt: false, insensitive: false }));
	assert(!matchHotkey(keyEvent(''), { key: '', alt: false, insensitive: true }));
});

Deno.test('clamp keeps every key of a coordinate inside the given range', () => {
	const lower = { x: 10, y: 20 };
	const upper = { x: 100, y: 200 };
	assertEquals(clamp(lower, { x: 50, y: 100 }, upper), { x: 50, y: 100 });
	assertEquals(clamp(lower, { x: 0, y: 0 }, upper), { x: 10, y: 20 });
	assertEquals(clamp(lower, { x: 500, y: 500 }, upper), { x: 100, y: 200 });
	// Each key is clamped on its own, so one axis may sit on either bound.
	assertEquals(clamp(lower, { x: 0, y: 500 }, upper), { x: 10, y: 200 });
});

Deno.test('clamp keeps the lower bound when the range is inverted', () => {
	// An element wider than its container yields an upper bound below the lower one,
	// which happens while a drag is clamped against a shrinking layer.
	assertEquals(clamp({ x: 10 }, { x: 500 }, { x: -30 }), { x: 10 });
	assertEquals(clamp({ x: 0 }, { x: -1 }, { x: -10 }), { x: 0 });
});
