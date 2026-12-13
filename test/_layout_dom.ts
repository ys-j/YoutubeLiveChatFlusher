// Shared fixture for the chat-layout tests.
//
// The layout reads rendered geometry through the `DOMMeasurer` adapter,
// so this fixture models only that adapter:
// the boxes and rectangles the layout measures, and how often it measures them.
// Everything else stays real happy-dom — element identity, shadow roots,
// attribute and class mutation, and the CSS cascade that lane-dependent user CSS drives.

import { LiveChatLayoutCache } from '../src/modules/chat_layout.mjs';
import type { DOMMeasurer } from "../src/modules/dom_measurer.mjs";
import { store } from '../src/modules/store.mjs';
import type * as Fake from 'happy-dom';
import { createWindow } from './_window.ts';

export type MessageOptions = {
	width?: number;
	height?: number;
	/** size the box takes once the `wrap` class is applied */
	wrappedWidth?: number;
	wrappedHeight?: number;
	/** font size the message resolves to */
	fontSize?: string;
	/** factor the layer CSS applies to the box of an `overlap` message */
	boxScale?: number;
	/** subpixel error of the measured rectangle */
	rectOffset?: number;
};

export type FixtureOptions = {
	/** number of layout lanes */
	lanes?: number;
	/** border-box width of the rendered layer */
	width?: number;
	/** border-box height of the rendered layer */
	height?: number;
	/** viewport top of the layer */
	top?: number;
	/** viewport left of the layer */
	left?: number;
	padding?: number;
	border?: number;
	boxSizing?: "border-box" | "content-box";
	/** transform scale the layer applies to its box */
	scaleX?: number;
	scaleY?: number;
	/** base font size of the layer */
	fontSize?: string;
};

export type Reads = {
	box: number;
	rect: number;
	style: number;
};

export type Size = {
	width: number;
	height: number;
};

/**
 * Pins the settings the layout reads, so measured values stay deterministic.
 * The returned object restores them when the block that bound it ends.
 */
export function pinLayoutSettings(): Disposable {
	const before = structuredClone(store.data);
	store.data.styles.line_height = '1';
	// The wrap threshold reads this, so leaving it at whatever a previous test set
	// would make the wrap cases order-dependent.
	store.data.styles.max_width = '100%';
	store.data.styles.layer_css = '';
	for (const key of Object.keys(store.data.cssTexts)) {
		store.data.cssTexts[key] = '';
	}
	store.data.others.direction = 0;
	store.data.others.overlapping = 0;
	return {
		[Symbol.dispose]() {
			Object.assign(store.data.styles, before.styles);
			Object.assign(store.data.others, before.others);
			Object.assign(store.data.cssTexts, before.cssTexts);
		},
	};
}

/**
 * Opens a layer host with a real shadow root, then models the measurements the
 * layout algorithm takes from it and from each message. Disposing the fixture closes
 * the window it was built in.
 */
export function layoutFixture(options: FixtureOptions = {}) {
	const {
		lanes = 10,
		top = 30,
		left = 20,
		padding = 0,
		border = 0,
		boxSizing = 'border-box',
		scaleX = 1,
		scaleY = 1,
		fontSize = '10px',
	} = options;
	let width = options.width ?? 100;
	let height = options.height ?? 100;

	const window = createWindow();
	const document = window.document;
	const host = document.createElement('div');
	// The specified box is shrunk by exactly the padding and borders the resolved
	// style reports, so the border-box size the layout derives from it equals
	// `width`/`height` under either box-sizing.
	const inset = boxSizing === 'border-box' ? 0 : 2 * (padding + border);
	host.style.boxSizing = boxSizing;
	host.style.padding = `${padding}px`;
	host.style.border = `${border}px solid black`;
	host.style.fontSize = fontSize;
	// The controller appends the layer's own CSS to the layer element.
	if (store.data.styles.layer_css) {
		host.style.cssText += `--yt-lcf-layer-css: below;${store.data.styles.layer_css}`;
	}

	const setBox = (w: number, h: number) => {
		width = w;
		height = h;
		host.style.width = `${w - inset}px`;
		host.style.height = `${h - inset}px`;
	};
	setBox(width, height);
	document.body.append(host);

	const root = host.attachShadow({ mode: 'closed' });
	// The panel mirrors the user's unprefixed `cssTexts` into this element, which can
	// change geometry per lane, so the cascade sees it here exactly as it does live.
	const userCss = document.createElement('style');
	userCss.id = 'userdefinedcss';
	userCss.textContent = store.data.cssTexts[''] ?? '';
	root.append(userCss);

	/**
	 * keyed by message id: happy-dom nodes and the `lib.dom` types
	 * the production modules use are structurally incompatible, so an element
	 * handed back from them cannot index a Map keyed by the fixture's own nodes.
	 */
	const measured = new Map<string, Reads>();
	const boxScales = new Map<string, number>();
	const rectOffsets = new Map<string, number>();
	/** unmodified box of a message */
	const boxes = new Map<string, Size>();
	/** box of a message carrying the `wrap` class */
	const wrappedBoxes = new Map<string, Size>();

	/**
	 * Counts a measurement of a message; the host's measurements are not counted.
	 */
	function count(el: Fake.Element, kind: keyof Reads) {
		const record = measured.get(el.id);
		if (record) record[kind]++;
	}

	function getBoxSize(el: Fake.Element): Size {
		const box = el.classList.contains('wrap') ? wrappedBoxes : boxes;
		const size = box.get(el.id);
		if (size === undefined) throw new TypeError(`No size for #${el.id}.`);
		return size;
	}

	const getHostBox = () => ({
		width: Math.round(width - 2 * border),
		height: Math.round(height - 2 * border),
	});

	function getMessageRect(el: Fake.HTMLElement): DOMRect {
		const factor = el.classList.contains('overlap') ? boxScales.get(el.id) : 1;
		if (factor === undefined) throw new TypeError(`No box scale for #${el.id}.`);
		const box = getBoxSize(el);
		const rectWidth = box.width * scaleX * factor;
		const rectHeight = box.height * scaleY * factor;
		// em offsets resolve against the cascaded font size, as they do live.
		const em = Number.parseFloat(window.getComputedStyle(el).fontSize);
		const offset = Number.parseFloat(el.style.bottom || el.style.top || '0') *
			(Number.isNaN(em) ? 0 : em) * scaleY;
		const originTop = top + border * scaleY;
		const y = el.style.bottom ? originTop + (height - 2 * border) * scaleY - offset - rectHeight : originTop + offset;
		const reversed = (store.data.others.direction & 2) > 0;
		const x = left + (reversed ? -rectWidth : getHostBox().width * scaleX);
		// DOMRect so the mutable `y` in moveTo() keeps `top`/`bottom` in sync like the real DOM.
		const yOffset = rectOffsets.get(el.id);
		if (yOffset === undefined) throw new TypeError(`No rect offset for #${el.id}`);
		return new DOMRect(x, y + yOffset, rectWidth, rectHeight);
	}

	// The layout's measurements.
	// Style resolves against the real cascade through this window,
	// which is the only realm here that has `getComputedStyle`.
	const measurer = {
		box: (el: Fake.HTMLElement) => {
			count(el, 'box');
			const isHost = el === host;
			return isHost ? getHostBox() : getBoxSize(el);
		},
		rect: (el: Fake.HTMLElement) => {
			count(el, 'rect');
			const isHost = el === host;
			if (isHost) return new DOMRect(left, top, width * scaleX, height * scaleY);
			else return getMessageRect(el);
		},
		style: (el: Fake.HTMLElement) => {
			count(el, 'style');
			return window.getComputedStyle(el);
		},
	};

	/**
	 * Creates a message in the layer and models the box the layout measures.
	 */
	function createMessage(id: string, messageOptions: MessageOptions = {}): HTMLElement {
		const {
			width: boxWidth = 20,
			height: boxHeight = 10,
			wrappedWidth = 100,
			wrappedHeight = 20,
			fontSize: messageFontSize,
			boxScale = 1,
			rectOffset = 0,
		} = messageOptions;
		const el = document.createElement('div');
		el.id = id;
		if (messageFontSize) el.style.fontSize = messageFontSize;
		measured.set(id, { box: 0, rect: 0, style: 0 });
		boxes.set(id, { width: boxWidth, height: boxHeight });
		wrappedBoxes.set(id, { width: wrappedWidth, height: wrappedHeight });
		boxScales.set(id, boxScale);
		rectOffsets.set(id, rectOffset);
		return el as unknown as HTMLElement;
	};

	return {
		// Disposing the fixture closes the window the layout reads through.
		[Symbol.asyncDispose]: () => window.happyDOM.close(),
		window,
		document,
		host,
		/** Resizes the rendered layer box. */
		setHostBox: (w: number, h: number) => setBox(w, h),
		root,
		userCss,
		measurer,
		cache: new LiveChatLayoutCache(
			root as unknown as ShadowRoot,
			lanes,
			measurer as unknown as DOMMeasurer
		),
		message: createMessage,
		/** How many times the layout measured each kind of this message. */
		reads: (el: { id: string }) => measured.get(el.id),
	};
}
