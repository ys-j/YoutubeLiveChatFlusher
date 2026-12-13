import { logger } from './logging.mjs';
import { store as s, DEFAULT_LINE_HEIGHT } from './store.mjs';
import { isAdShowing } from './dom_utils.mjs';
import { DOMMeasurer } from './dom_measurer.mjs';
/** @import { LiveChatController } from './chat_controller.mjs' */

export class LiveChatLayer {
	/** @type {LiveChatController} */
	#controller;

	/** @type {number} */
	#initialElemCount;

	/**
	 * Container element of the layer
	 * @type {HTMLDivElement}
	 */
	element;

	/**
	 * Shadow root containing all messages
	 * @type {ShadowRoot}
	 */
	root;

	/**
	 * Maximum number of messages to display
	 * @type {number}
	 */
	limit = 0;

	/**
	 * Creates new layer.
	 * @param {LiveChatController} controller controller
	 * @param {HTMLDivElement} [div] container element
	 */
	constructor(controller, div = undefined) {
		this.#controller = controller;
		this.element = div || document.createElement('div');
		this.element.id = 'yt-lcf-layer';
		this.element.setAttribute('data-layer', '1');
		this.element.setAttribute('role', 'marquee');
		this.element.setAttribute('aria-live', 'off');
		this.element.tabIndex = -1;

		const resizeObserver = new ResizeObserver(() => {
			this.clear();
			const inputEl = /** @type {HTMLInputElement | undefined} */ (this.#controller.panel.form?.elements.namedItem('animation_duration'));
			this.resetAnimationDuration(inputEl);
			this.resetFontSize();

			const video = this.element.parentElement?.querySelector('video');
			if (video) {
				const maskPos = {
					x: `calc(${video.style.left || '0px'} - ${this.element.style.left || '0px'})`,
					y: `calc(${video.style.top || '0px'} - ${this.element.style.top || '0px'})`,
				};
				this.element.style.maskPosition = `0px 0px, ${maskPos.x} ${maskPos.y}`;
				this.element.style.maskSize = `100% 100%, ${video.style.width} ${video.style.height}`;
			}
		});
		resizeObserver.observe(this.element);

		this.root = this.element.attachShadow({ mode: 'closed' });
		const link = document.createElement('link');
		link.rel = 'stylesheet';
		link.href = browser.runtime.getURL('../styles/layer.css');
		const styles = ['customcss', 'userdefinedcss'].map(id => {
			const element = document.createElement('style');
			element.id = id;
			return element;
		});
		this.root.append(link, ...styles);
		this.#initialElemCount = this.root.childElementCount;

		/** @type {(records: MutationRecord[], observer?: MutationObserver) => void} */
		const callbackOnRemoved = (records, observer) => {
			for (const r of records) {
				for (const removed of r.removedNodes) {
					if (removed instanceof HTMLElement && removed.parentNode !== this.root) {
						this.#controller.layoutCache?.delete(removed);
					}
				}
			}
			const over = this.root.childElementCount - (this.limit || Infinity);
			let i = this.#initialElemCount;
			if (observer && i < over) {
				// Suppress re-entrancy while evicting so each removal is handled once here.
				const mutations = observer.takeRecords();
				observer.disconnect();
				while (i++ < over) {
					const oldest = this.root.children[this.#initialElemCount];
					if (!(oldest instanceof HTMLElement)) break;
					this.#controller.layoutCache?.delete(oldest);
					oldest.remove();
				}
				callbackOnRemoved(mutations);
				observer.observe(this.root, { childList: true });
			}
		};
		const mutationObserver = new MutationObserver(callbackOnRemoved);
		mutationObserver.observe(this.root, { childList: true });
		this.clear();
	}

	get count() {
		return this.root.childElementCount - this.#initialElemCount;
	}

	/**
	 * Removes all messages.
	 * @returns {LiveChatLayer} layer
	 */
	clear() {
		this.#controller.layoutCache?.clear();
		const styles = this.root.querySelectorAll('link,style');
		this.root.replaceChildren(...styles);
		return this;
	}

	/**
	 * Hides the layer.
	 */
	hide() {
		this.element.hidden = true;
		this.element.ariaHidden = 'true';
		this.element.style.display = 'none';
		this.clear();
	}

	/**
	 * Shows the layer.
	 */
	show() {
		this.element.hidden = false;
		this.element.ariaHidden = 'false';
		this.element.style.display = 'block';
	}

	/**
	 * Resets the animation duration.
	 * @param {HTMLInputElement} [inputElem] element of `<input name="animation_duration">`
	 * @param {number} [pxPerSec] pixels to move per second
	 */
	resetAnimationDuration(inputElem, pxPerSec = s.others.px_per_sec) {
		if (pxPerSec > 0) {
			const durationBySpeed = (DOMMeasurer.rect(this.element).width / pxPerSec) || 8;
			s.data.styles.animation_duration = durationBySpeed.toFixed(1) + 's';
			if (inputElem) inputElem.value = durationBySpeed.toFixed(1);
		} else {
			if (inputElem) s.data.styles.animation_duration = inputElem.value + 's';
		}
		this.element.style.setProperty('--yt-lcf-animation-duration', s.styles.animation_duration);
	}

	/**
	 * Resets the font size.
	 * @param {number} numOfLines number of lines
	 */
	resetFontSize(numOfLines = s.others.number_of_lines) {
		const rect = DOMMeasurer.rect(this.element);
		if (!rect.height) return;
		const lhf = Number.parseFloat(s.styles.line_height) || DEFAULT_LINE_HEIGHT;
		if (numOfLines > 0) {
			const sizeByLines = (rect.height / lhf / numOfLines) | 0;
			this.element.style.setProperty('--yt-lcf-font-size', [
				`${sizeByLines}px`,
				`max(${s.styles.font_size}, ${sizeByLines}px)`,
				`min(${s.styles.font_size}, ${sizeByLines}px)`,
			][s.others.type_of_lines]);
			this.#controller.layoutCache.resize(numOfLines);
		} else {
			const fs = Number.parseFloat(s.styles.font_size);
			const linesBySize = (rect.height / lhf / fs) | 0;
			this.element.style.setProperty('--yt-lcf-font-size', s.styles.font_size);
			this.#controller.layoutCache.resize(linesBySize);
		}
	}

	/**
	 * Updates style of current items.
	 * @param {string} [type] name of type to filter
	 */
	updateCurrentItemStyle(type = undefined) {
		const items = Array.from(this.root.children).filter(type ? c => c.classList.contains(type) : c => c.tagName === 'DIV');
		for (const item of items) {
			this.#controller.updateCurrentItem(/** @type {HTMLElement} */ (item));
		}
	}

	/**
	 * Moves the layer to the given coordinates.
	 * @param {number} x x-coordinate
	 * @param {number} y y-coordinate
	 */
	move(x, y) {
		this.element.style.left = `${x}px`;
		this.element.style.top = `${y}px`;
	}

	/**
	 * Autofits the layer to the video size.
	 * @param {boolean} fit whether autofits to the video size
	 */
	autofit(fit) {
		const ls = this.element.style;
		const props = /** @type {const} */ (['left', 'top', 'width', 'height']);
		if (fit) {
			const vs = this.element.parentElement?.querySelector('video')?.style;
			if (vs) for (const p of props) ls[p] = vs[p];
		} else {
			const styleMap = new Map(s.styles.layer_css.split(/\s*;\s*/g).map(kv => {
				const [k = '', v = ''] = kv.split(/\s*:\s*/, 2);
				return [k.toLowerCase(), v];
			}));
			for (const p of props) ls[p] = styleMap.get(p) || '';
		}
	}
}

/**
 * @typedef SegmentInfo
 * @prop {?string} label
 * @prop {?number} score
 * @prop {object} mask
 * @prop {TypedArray} mask.data
 * @prop {number} mask.width
 * @prop {number} mask.height
 * @prop {number} mask.channels
 */

/**
 * @typedef {(result: SegmentInfo[] | undefined) => void} SegmentationCallback
 */

export class VideoFrameSegmenter {
	/** @type {[number, number]} */
	static TARGET_SIZE = [256, 144];
	static ERROR_ATTEMPTS = 10;

	/** @type {SegmentationCallback} */ #callback;
	/** @type {number} */ #reqId = 0;
	/** @type {number} */ #errorCount = 0;
	/** @type {boolean} */ #disconnected = true;

	/**
	 * @param {SegmentationCallback} callback
	 */
	constructor(callback) {
		this.#callback = callback;
		this.offscreen = new OffscreenCanvas(...VideoFrameSegmenter.TARGET_SIZE);
		this.context = this.offscreen.getContext('bitmaprenderer');
	}

	/**
	 * @param {HTMLVideoElement} video
	 */
	async #sendFrame(video) {
		const [resizeWidth, resizeHeight] = VideoFrameSegmenter.TARGET_SIZE;
		const bitmap = await createImageBitmap(video, { resizeWidth, resizeHeight });
		this.context?.transferFromImageBitmap(bitmap);
		const mask = await this.offscreen.convertToBlob({ type: 'image/webp', quality: .3 });
		const result = await browser.runtime.sendMessage({ mask });
		if (result && typeof result === 'object' && 'error' in result) {
			const { name, message } = result.error;
			throw new DOMException(message, name);
		}
		return result;
	}

	/**
	 * @param {HTMLVideoElement} video
	 * @param {LiveChatLayer} layer
	 */
	observe(video, layer) {
		this.#errorCount = 0;
		let inProgress = false;
		let lastTime = 0;
		/** @type {(err: unknown) => boolean} */
		const isFatalError = err => {
			const patterns = [/due to previous failure/];
			if (Error.isError(err)) {
				const names = ['NotAllowedError', 'NotSupportedError', 'OperationError', 'SecurityError', 'TypeError'];
				return names.includes(err.name) || patterns.some(pat => pat.test(err.message));
			} else {
				return patterns.some(pat => pat.test(`${err}`));
			}
		};
		const canProcess = () => {
			const player = /** @type {?HTMLElement} */ (video.closest('#movie_player'));
			return (
				!inProgress
				&& document.visibilityState === 'visible'
				&& layer.count > 0
				&& !video.paused
				&& !video.ended
				&& (player ? !isAdShowing(player) : false)
			);
		};
		/** @type {VideoFrameRequestCallback} */
		const frame = (now, _metadata) => {
			if (this.#disconnected) return;
			if (canProcess() && now > lastTime + 33) {
				inProgress = true;
				lastTime = now;
				this.#sendFrame(video).then(result => {
					if (this.#disconnected) return;
					this.#callback(result);
					this.#errorCount = 0;
				}).catch(reason => {
					logger.warn(reason);
					if (isFatalError(reason) || this.#errorCount++ >= VideoFrameSegmenter.ERROR_ATTEMPTS) {
						this.disconnect(video);
					}
				}).finally(() => {
					inProgress = false;
				});
			}
			this.#reqId = video.requestVideoFrameCallback(frame);
		};
		this.#disconnected = false;
		this.#reqId = video.requestVideoFrameCallback(frame);
		logger.info('Person detection started.');
	}

	/**
	 * @param {HTMLVideoElement} [video]
	 */
	disconnect(video = undefined) {
		if (this.#disconnected) return;
		this.#disconnected = true;
		if (this.#reqId) video?.cancelVideoFrameCallback(this.#reqId);
		logger.info('Person detection stopped.');
	}
}
