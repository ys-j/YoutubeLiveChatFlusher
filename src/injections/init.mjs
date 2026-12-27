/**
 * @param {string} loggingPath
 * @param {string} nonce
 */
export default function (loggingPath, nonce) {
	import(loggingPath).then((/** @type {typeof import('../modules/logging.mjs')} */ { logger }) => {
		logger.debug('Initialization script was injected.');
		return logger;
	}).then(function init(logger, attempts = 0) {
		const MAX_ATTEMPTS = 10;
		if ('ytInitialData' in self && self.ytInitialData && 'ytcfg' in self) {
			const ev = new CustomEvent(`ytlcf-message:${nonce}`, {
				detail: {
					ytInitialData: {
						...self.ytInitialData,
						// @ts-expect-error: Optional property access
						playerResponse: self.ytInitialPlayerResponse,
					},
					// @ts-expect-error: Dynamic property access
					ytcfg: self.ytcfg?.d?.(),
				},
			});
			const dispatch = () => {
				// @ts-expect-error: Dynamic property access
				if (Object.hasOwn(self.ytInitialData ?? {}, 'playerOverlays')) {
					const timer = setInterval(() => {
						if (document.querySelector('#movie_player video')) {
							clearInterval(timer);
							self.dispatchEvent(ev);
						} else {
							logger.debug('Waiting for <video> element.');
						}
					}, 1000);
				} else {
					self.dispatchEvent(ev);
				}
			};
			if (document.visibilityState === 'visible') {
				dispatch();
			} else {
				logger.debug(
					'Initialization begins after the visibility state becomes "visible".'
				);

				let started = false;

				const startWhenVisible = () => {
					if (started || document.visibilityState !== 'visible') {
						return;
					}

					started = true;
					clearInterval(visibilityTimer);
					document.removeEventListener('visibilitychange', startWhenVisible);
					dispatch();
				};

				const visibilityTimer = setInterval(startWhenVisible, 1000);

				document.addEventListener(
					'visibilitychange',
					startWhenVisible,
					{ passive: true }
				);

				startWhenVisible();
			}
		} else if (attempts++ < MAX_ATTEMPTS) {
			logger.debug(`Waiting for the page to load; retrying ${attempts} of ${MAX_ATTEMPTS}`);
			setTimeout(init, 1000, logger, attempts);
		} else {
			logger.error(`Failed to initialize after ${MAX_ATTEMPTS} attempts.`);
		}
	});
}
