/**
 * @typedef DOMMeasurer measurements a layout decision takes from an element
 * @prop {(el: Element) => Pick<DOMRect, "width" | "height" | "x" | "y">} box padding box, as `clientWidth`/`clientHeight` report it (rounded, padding included, borders excluded)
 * @prop {(el: HTMLElement) => Pick<DOMRect, "width" | "height" | "x" | "y">} offset offset box, as `offsetWidth`/`offsetHeight` report it
 * @prop {(el: Element) => DOMRect} rect border box in the viewport, transform included
 * @prop {(el: Element) => CSSStyleDeclaration} style resolved style
 */

/**
 * Reads geometry from the live document.
 * @type {DOMMeasurer}
 */
export const DOMMeasurer = {
	box(el) {
		return {
			width: el.clientWidth,
			height: el.clientHeight,
			x: el.clientLeft,
			y: el.clientTop,
		};
	},
	offset(el) {
		return {
			width: el.offsetWidth,
			height: el.offsetHeight,
			x: el.offsetLeft,
			y: el.offsetTop,
		};
	},
	rect(el) {
		return el.getBoundingClientRect();
	},
	style(el) {
		const view = el.ownerDocument?.defaultView;
		if (!view) throw new TypeError('element has no browsing context');
		return view.getComputedStyle(el);
	},
};
