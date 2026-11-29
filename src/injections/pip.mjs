/**
 * @param {string} loggingPath absolute path to the logging module
 * @param {object} params parameters for the script
 * @param {string} params.cssUrl URL of the CSS file to inject
 * @param {string} params.pipMarkerText text to display in the pip marker
 * @param {string} params.utilsPath absolute path to the utils module
 * @param {typeof import("../modules/store.mjs").DEFAULT_CONFIG.hotkeys} params.hotkeys hotkeys to bind
 */
export default function (loggingPath, params) {
	(function initPipMenu() {
		const pipmenuTop = document.getElementById('yt-lcf-pp');
		if (self.documentPictureInPicture) {
			const pipmenu = pipmenuTop || self.documentPictureInPicture?.window?.document.getElementById('yt-lcf-pp');
			pipmenu?.addEventListener('click', async () => {
				const pipWindow = self.documentPictureInPicture?.window;
				if (pipWindow) {
					pipWindow.close();
				} else {
					const player = document.getElementById('yt-lcf-layer')?.closest('#player-container');
					/** @type {?HTMLElement | undefined} */
					const settingsButton = player?.querySelector('.ytp-settings-button[aria-expanded="true"]');
					settingsButton?.click();
					if (player) await openPip(player);
				}
			}, { passive: true });
		} else {
			if (pipmenuTop) pipmenuTop.hidden = true;
		}

		/**
		 * @typedef MoviePlayer
		 * @prop {(width: number, height: number) => void} [setSize]
		 * @prop {() => void} [wakeUpControls]
		 */

		/**
		 * Creates and opens document picture-in-picture window of the video player container.
		 * @param {Element} container element of video player container
		 * @returns {Promise<Window>} document picture-in-picture window
		 */
		async function openPip(container) {
			const parent = container.parentElement;
			if (!parent) throw new Error('No parent element.');
			/** @type {?(HTMLElement & MoviePlayer)} */
			const player = container.querySelector('#movie_player');
			if (!player) throw new Error('No movie player element.');

			const pipWindow = await top?.documentPictureInPicture?.requestWindow({
				width: parent.clientWidth,
				height: parent.clientHeight,
			});
			if (!pipWindow) throw new Error('Document Picture-in-Picture API is not implemented.');

			try {
				void pipWindow.origin;
			} catch (cause) {
				pipWindow.close();
				throw new Error('Access to document picture-in-picture window was denied.', { cause });
			}

			const eventAborter = new AbortController();
			/** @type {AddEventListenerOptions} */
			const capturedOpts = { capture: true, signal: eventAborter.signal };
			/** @type {AddEventListenerOptions} */
			const passiveOpts = { passive: true, signal: eventAborter.signal };

			/** @type {typeof import("../modules/logging.mjs")} */
			const { logger } = await import(loggingPath);
			/** @type {typeof import("../modules/utils.mjs")} */
			const { matchHotkey } = await import(params.utilsPath);

			const disableHotkeys = disableKeyboardShortcutOnParentWindow.bind(params.hotkeys, matchHotkey);
			const enableHotkeys = enableKeyboardShortcutOnChildWindow.bind(params.hotkeys, matchHotkey);
			top?.addEventListener('keydown', disableHotkeys, capturedOpts);
			pipWindow.addEventListener('keydown', enableHotkeys, capturedOpts);

			const pipMarker = document.createElement('span');
			pipMarker.id = 'yt-lcf-pip-marker';
			pipMarker.textContent = params.pipMarkerText || '';
			container.before(pipMarker);

			const pipDoc = pipWindow.document;
			buildPipDocument(pipDoc, container, logger);

			top?.addEventListener('yt-navigate-finish', () => {
				const pipTitleEl = pipDoc.querySelector('title');
				if (pipTitleEl) {
					const title = document.querySelector('h1.ytd-watch-metadata')?.textContent;
					pipTitleEl.textContent = title || 'YouTube';
				}
			}, passiveOpts);

			const video = player.querySelector('video');
			/** @type {?HTMLElement} */
			const overlay = player.querySelector('.ytp-iv-video-content');

			const pointerEvents = {
				/** @param {string} value */
				_set(value) {
					if (video) video.style.pointerEvents = value;
					if (overlay) overlay.style.pointerEvents = value;
				},
				disable() { this._set('none'); },
				enable() { this._set(''); },
			};
			pointerEvents.disable();

			const resizePlayer = () => {
				// Keep YouTube's video, controls and chapter geometry in sync without scaling the seek bar.
				player.setSize?.(pipWindow.innerWidth, pipWindow.innerHeight);
			};
			let resizeReqId = 0;
			const resizeAfterStyles = () => {
				// Copied styles can change the video position without a window resize.
				resizeReqId ||= pipWindow.requestAnimationFrame(() => {
					resizeReqId = 0;
					resizePlayer();
				});
			};
			resizeAfterStyles();

			/** @param {MouseEvent} e */
			const forwardMouseEvent = e => {
				if (e.type === 'mousemove') player.wakeUpControls?.();
				// YouTube's drag listeners remain on the opener document when its player moves.
				top?.document.dispatchEvent(new MouseEvent(e.type, e));
			};

			pipDoc.head.addEventListener('load', resizeAfterStyles, capturedOpts);
			video?.addEventListener('loadedmetadata', resizePlayer, passiveOpts);
			video?.addEventListener('loadeddata', resizePlayer, passiveOpts);
			pipWindow.addEventListener('resize', resizePlayer, passiveOpts);
			pipWindow.addEventListener('mousemove', forwardMouseEvent, passiveOpts);
			pipWindow.addEventListener('mouseup', forwardMouseEvent, passiveOpts);

			pipWindow.addEventListener('pagehide', () => {
				eventAborter.abort();
				if (resizeReqId) pipWindow.cancelAnimationFrame(resizeReqId);
				const parent = pipMarker.parentElement || top?.document.getElementById('player-container-inner');
				if (parent) {
					parent.append(container);
					player.setSize?.(parent.clientWidth, parent.clientHeight);
				}
				pointerEvents.enable();
				if (top?.document.contains(pipMarker)) pipMarker.remove();
			}, passiveOpts);

			logger.info('PiP /w chat window is created successfully.');
			return pipWindow;
		}

		/**
		 * @typedef {typeof import("../modules/logging.mjs").logger} Logger
		 */

		/**
		 * @param {Document} pipDoc
		 * @param {Element} containerEl
		 * @param {Logger} logger
		 */
		function buildPipDocument(pipDoc, containerEl, logger) {
			const rootAttrs = pipDoc.documentElement.attributes;
			for (const attr of document.documentElement.attributes) {
				rootAttrs.setNamedItem(attr.cloneNode());
			}

			const metaEl = document.createElement('meta');
			metaEl.setAttribute('charset', 'utf-8');
			const titleEl = document.createElement('title');
			titleEl.textContent = document.querySelector('h1.ytd-watch-metadata')?.textContent || 'YouTube';

			/** @type {(HTMLLinkElement | HTMLStyleElement)[]} */
			const copiedStyles = [];
			for (const sheet of document.styleSheets) {
				if (sheet.href) {
					const link = document.createElement('link');
					link.rel = 'stylesheet';
					link.type = sheet.type;
					link.media = Array.from(sheet.media).join();
					link.href = sheet.href;
					copiedStyles.push(link);
				} else {
					try {
						const rules = sheet.cssRules;
						const style = document.createElement('style');
						style.textContent = Array.from(rules, rule => rule.cssText).join('');
						copiedStyles.push(style);
					} catch (err) {
						logger.warn(err, sheet.ownerNode);
					}
				}
			}

			const linkEl = document.createElement('link');
			linkEl.rel = 'stylesheet';
			linkEl.type = 'text/css';
			linkEl.href = params.cssUrl;
			const styleEl = document.createElement('style');
			styleEl.textContent = `\
:root,body,body>*{height:100%;overflow:hidden}\
.ytp-miniplayer-button,.ytp-size-button,.ytp-fullscreen-button{display:none!important}\
#yt-lcf-pp{display:none!important}`;

			pipDoc.head.append(metaEl, titleEl, ...copiedStyles, linkEl, styleEl);
			pipDoc.body.append(containerEl);
			pipDoc.body.dataset.browser = document.body.dataset.browser;
		}

		/**
		 * @this {Record<string, import("../modules/utils.mjs").HotkeyConfig>}
		 * @param {import("../modules/utils.mjs").matchHotkey} matchHotkey
		 * @param {KeyboardEvent} e
		 */
		function disableKeyboardShortcutOnParentWindow(matchHotkey, e) {
			if (['f', 'i', 't', 'escape'].includes(e.key.toLowerCase())) {
				e.stopPropagation();
			} else if (Object.values(this).some(hotkey => matchHotkey(e, hotkey))) {
				// transfer keyboard event to pip window
				top?.documentPictureInPicture?.window?.dispatchEvent(new KeyboardEvent('keydown', e));
			}
		}

		/**
		 * @this {Record<string, import("../modules/utils.mjs").HotkeyConfig>}
		 * @param {import("../modules/utils.mjs").matchHotkey} matchHotkey
		 * @param {KeyboardEvent} e
		 */
		function enableKeyboardShortcutOnChildWindow(matchHotkey, e) {
			if (['f', 'i', 't', 'escape', 'k'].includes(e.key.toLowerCase())) return;
			if (!e.repeat && !e.ctrlKey && !e.metaKey) {
				const document = top?.documentPictureInPicture?.window?.document;
				const selectorMap = {
					layer: '#yt-lcf-cb',
					panel: '#yt-lcf-pm',
					pip: '#yt-lcf-pp',
				};
				for (const [feat, selector] of Object.entries(selectorMap)) {
					if (matchHotkey(e, this[feat])) {
						// The click consumes the event, so it must not be forwarded to the parent window.
						const trigger = /** @type {?HTMLElement} */ (document?.querySelector(selector));
						return trigger?.click();
					}
				}
			}
			// transfer keyboard event to parent window
			top?.document.dispatchEvent(new KeyboardEvent('keydown', e));
		}
	})();
}
