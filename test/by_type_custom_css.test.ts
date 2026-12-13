// Pins the By-type custom CSS chain end to end.
//
// The settings form writes each `<type>_css` field into `store.cssTexts[".<type>"]`, the
// controller injects `:host>.<type>{…}` into the layer, and `layoutChatItem()` looks the
// same key up again through the element's own classes. All three halves name the type
// independently, so a name that the renderer never puts on an element makes the setting
// silently inert: it saves, the rule gets injected, and nothing happens. These tests
// compare the three against each other, using the real message templates as the source of
// truth for which classes exist.
import './_globals.ts';

import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { createWindow, settle } from './_window.ts';
import { store } from '../src/modules/store.mjs';
import type * as Fake from 'happy-dom';

const read = (path: string) => Deno.readTextFileSync(new URL(path, import.meta.url));
const panelSource = read('../src/templates/panel_form.html');
const templateSource = read('../src/templates/template_chat_message.html');

/**
 * The `<type>_css` fields the By-type tab offers, i.e. the ones
 * `LiveChatPanel#updateStorage()` routes into `store.cssTexts`.
 * `layer_css` and `user_defined_css` are handled by their own branches there.
 */
const cssFields = [...panelSource.matchAll(/name=([a-z_]+)_css/g)]
	.map(m => m[1]!)
	.filter(name => name !== 'layer' && name !== 'user_defined');

/**
 * Counts the same attributes without requiring them to be unquoted. The strict
 * extraction above only works while the form writes `name=` bare, and a field it
 * stops matching would silently narrow every test below instead of failing, so the
 * two counts have to stay equal.
 */
const allCssFields = (panelSource.match(/name=["']?[a-z_]+_css/g) ?? []).length;

type MessageType = {
	/** `<template>` the element comes from */
	template: string;
	/** subtype the factory adds at creation time (`membership`/`milestone`, author type) */
	subtype?: string;
	/** class `LiveChatController#markIfYours()` adds after rendering */
	yours?: boolean;
};

/**
 * Keyed by the internal type name: the value `chat_message.mjs` hands to
 * `LiveChatItemFactory#new()` and the key `store.parts` uses.
 *
 * `gift` and `poll` are absent on purpose: neither names a By-type setting, so neither
 * is a `cssTexts` key nor a form field. `gift` still inherits the `membership` class,
 * which the tests only ever reach through a `membership` message.
 */
const MESSAGE_TYPES: Record<string, MessageType> = {
	normal: { template: 'text', subtype: 'normal' },
	verified: { template: 'text', subtype: 'verified' },
	member: { template: 'text', subtype: 'member' },
	moderator: { template: 'text', subtype: 'moderator' },
	owner: { template: 'text', subtype: 'owner' },
	you: { template: 'text', subtype: 'normal', yours: true },
	membership: { template: 'membership', subtype: 'membership' },
	milestone: { template: 'membership', subtype: 'milestone' },
	paid_message: { template: 'paid_message' },
	paid_sticker: { template: 'paid_sticker' },
};

/**
 * A chat layer holding one element per message type, built from the real templates.
 *
 * Two departures from the live layer, both forced by happy-dom: the shadow root stays
 * open, because happy-dom only cascades a shadow root's own stylesheets when it is open,
 * and the rule under test is supplied inline rather than through `layer.css`, because
 * happy-dom keeps the selector of a CSS-nesting rule but drops its nested declarations.
 * The templates, the class handling, the injected rule shape and the cascade are the real
 * ones.
 */
async function layerFixture() {
	const window = createWindow();
	const document = window.document;
	const host = document.createElement('div');
	document.body.append(host);
	const root = host.attachShadow({ mode: 'open' });

	// Mirrors the element both #applyInitialStyles() and updateStorage() rewrite.
	const customCss = document.createElement('style');
	customCss.id = 'customcss';
	root.append(customCss);

	const templates = new Map<string, Fake.Element>();
	const doc = new window.DOMParser().parseFromString(templateSource, 'text/html');
	for (const template of doc.getElementsByTagName('template')) {
		const element = template.content?.firstElementChild;
		if (element) templates.set(template.id, element);
	}
	assert(templates.size > 0, 'the message templates did not parse');

	/** Clones one template in the way `LiveChatItemFactory#new()` does. */
	const render = (type: string) => {
		const { template, subtype, yours } = MESSAGE_TYPES[type]!;
		const el = templates.get(template)!.cloneNode(true) as Fake.HTMLElement;
		el.id = type;
		if (subtype) el.classList.add(subtype);
		if (yours) el.classList.add('you');
		root.append(el);
		return el;
	};

	await settle();
	return {
		window,
		customCss,
		render,
		[Symbol.asyncDispose]: () => window.happyDOM.close(),
	};
}

Deno.test('every By-type CSS field names a message type the renderer knows', () => {
	// The two fields the extraction filters out are the only ones it may miss.
	assertEquals(cssFields.length + 2, allCssFields, 'a By-type CSS field stopped being discoverable in the form');
	for (const field of cssFields) {
		assert(field in MESSAGE_TYPES, `${field}_css names no message type the renderer emits`);
		assert(`.${field}` in store.data.cssTexts, `store.cssTexts has no ".${field}" for the ${field}_css field`);
	}
});

Deno.test('every By-type selector reaches the element its type renders to', async () => {
	await using fixture = await layerFixture();
	for (const field of cssFields) {
		assert(field in MESSAGE_TYPES, `${field}_css names no message type the renderer emits`);
		const el = fixture.render(field);
		// chat_controller.mjs writes `:host>.<field>` from the store key, and
		// chat_layout.mjs resolves the same key out of the element's class list.
		assert(
			el.matches(`.${field}`),
			`:host>.${field} matches nothing (a ${field} message renders "${el.className}")`,
		);
	}
});

Deno.test('no cssTexts key is unreachable from a rendered element', async () => {
	await using fixture = await layerFixture();
	const types = Object.keys(MESSAGE_TYPES);
	const elements = types.map(fixture.render);
	for (const key of Object.keys(store.data.cssTexts)) {
		if (!key) continue; // the empty key holds the free-form User CSS
		assert(
			elements.some(el => el.matches(key)),
			`store.cssTexts["${key}"] is dead: no message element carries that class`,
		);
	}
});

Deno.test('every By-type rule reaches its element through the layer cascade', async () => {
	await using fixture = await layerFixture();
	const marker = 'rgb(1, 2, 3)';
	for (const field of cssFields) {
		assert(field in MESSAGE_TYPES, `${field}_css names no message type the renderer emits`);
		const el = fixture.render(field);
		// The exact shape #applyInitialStyles() appends to the #customcss element. The
		// field name comes from the form and the classes from the template, so this only
		// passes where the two agree.
		fixture.customCss.textContent = `:host>.${field}{background-color:${marker}}`;
		await settle();
		assertEquals(
			fixture.window.getComputedStyle(el).backgroundColor,
			marker,
			`a ${field}_css rule never reaches the element that type renders`,
		);
	}

	// Negative control: the assertions above have to be able to fail. Comparing against
	// `marker` would be vacuous, because happy-dom leaves an unmatched property unset
	// and never returns the rule's own value; the decoy rule's value is the only thing
	// that reveals a cascade which matches `:host>` without checking the class.
	const negative = fixture.render('paid_message');
	const decoy = 'rgb(9, 9, 9)';
	fixture.customCss.textContent = `:host>.never_rendered{background-color:${decoy}}`;
	await settle();
	assertNotEquals(
		fixture.window.getComputedStyle(negative).backgroundColor,
		decoy,
		'the layer cascade reaches an element whose class the :host> selector does not name',
	);
});
