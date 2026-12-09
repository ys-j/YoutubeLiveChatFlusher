import { logger } from './logging.mjs';
import { fetchInnerTube } from './innertube.mjs';
import { formatMilliseconds, sleep } from './utils.mjs';

const MIN_SLEEP_MS = 250;
const MAX_ATTEMPTS = 10;

export class ReplayActionBuffer {
	/** @type {Map<number, Set<LiveChat.LiveChatItemAction>>} */
	#map = new Map();
	/** @type {number[]} */
	#sortedTimes = [];
	#lastOffset = 0;

	/**
	 * Parses the raw replay actions and adds them to buffer.
	 * @param {LiveChat.ReplayChatItemAction[]} rawActions
	 */
	pushActions(rawActions) {
		let sortNeeded = false;
		for (const container of rawActions) {
			const rawAction = container.replayChatItemAction;
			const time = +rawAction.videoOffsetTimeMsec;
			const actions = rawAction.actions;

			let set = this.#map.get(time);
			if (!set) {
				set = new Set();
				this.#map.set(time, set);
				this.#sortedTimes.push(time);
				sortNeeded = true;
			}
			for (const a of actions) set.add(a);
		}
		if (sortNeeded) this.#sortedTimes.sort((a, b) => a - b);
	}

	/**
	 * Gets the pending actions between the last offset and the current one.
	 * @param {number} currentOffset
	 * @returns {LiveChat.LiveChatItemAction[]}
	 */
	getPendingActions(currentOffset) {
		if (currentOffset < this.#lastOffset) {
			this.update(currentOffset - 1000);
		}
		/** @type {LiveChat.LiveChatItemAction[]} */
		const result = [];
		const lowerBound = this.#lastOffset + 1;
		if (currentOffset < lowerBound || this.#sortedTimes.length === 0) {
			this.update(currentOffset);
			return result;
		}
		const startIndex = binarySearch(this.#sortedTimes, lowerBound);
		for (let i = startIndex, l = this.#sortedTimes.length; i < l; i++) {
			const time = this.#sortedTimes[i];
			if (time > currentOffset) break;
			const actions = this.#map.get(time);
			if (actions) for (const a of actions) result.push(a);
		}
		this.update(currentOffset);
		return result;
	}

	clear() {
		this.#map.clear();
		this.#sortedTimes.length = 0;
		this.#lastOffset = 0;
	}

	/**
	 * @param {number} offset
	 */
	update(offset) {
		this.#lastOffset = offset;
	}

	get size() {
		return this.#map.size;
	}
}

/**
 * @typedef ContinuationTokenContainer
 * @prop {string} continuation
 */

/**
 * @typedef SeekInfo
 * @prop {number} offset
 */

/** @type {() => void} */
const giveUp = () => logger.error(`Giving up after ${MAX_ATTEMPTS} attempts without a continuation token.`);
/** @type {(attempts: number) => void} */
const warnRetrying = attempts => logger.warn(`The response contains no continuation token. Attempts: ${attempts}/${MAX_ATTEMPTS}.`);

/**
 * Generates the replay chat actions from the response of InnerTube API.
 * @param {AbortSignal} signal signal for aborting fetching
 * @param {string} initialContinuation initial continuation token
 * @param {string} nonce nonce for the custom event
 * @param {HTMLVideoElement} [video] `<video>` element
 * @returns {AsyncGenerator<LiveChat.ReplayChatItemAction[]>} chat actions generator
 */
export async function* getReplayChatActionsAsyncIterable(signal, initialContinuation, nonce, video) {
	const url = new URL('https://www.youtube.com/youtubei/v1/live_chat/get_live_chat_replay');
	url.searchParams.set('prettyPrint', 'false');

	/** @type {Map<string, string>} */
	const continuations = new Map();
	/** @type {ContinuationTokenContainer} */
	let body = { continuation: initialContinuation };
	/** @type { { actions: LiveChat.ReplayChatItemAction[] } } */
	let contents = { actions: [] };

	/** @type {SeekInfo | undefined} */
	let seekInfo;
	let aborter = new AbortController();
	/** @type {(ms: number) => Promise<void>} */
	const resetAborterAndSleep = ms => {
		aborter = new AbortController();
		return sleep(ms, { signal: aborter.signal });
	};
	signal.addEventListener(`ytlcf-seek:${nonce}`, e => {
		seekInfo = /** @type {SeekInfo} */ (e.detail);
		logger.debug(`Reference offset was set to ${formatMilliseconds(seekInfo.offset)}`);
		aborter.abort();
	});
	let playbackRate = 1;
	signal.addEventListener(`ytlcf-ratechange:${nonce}`, e => {
		playbackRate = e.detail?.rate || 1;
		logger.debug(`Playback rate was set to x${playbackRate}`);
	});

	let prev = body.continuation;
	let prevOffset = 0;
	let attempts = 0;
	while (!signal.aborted && prev) {
		let i = 0;
		while (continuations.has(prev) && ++i < continuations.size) {
			if (isCyclicMap(continuations)) return [];
			prev = continuations.get(prev) || '';
			body = { continuation: prev };
		}
		contents = await getContentsAsync(url, body);
		let sleepMs = MIN_SLEEP_MS;
		if (contents.actions) yield contents.actions;
		if (seekInfo) {
			const next = getContinuation(contents, true, seekInfo.offset);
			if (!next) {
				if (++attempts > MAX_ATTEMPTS) return giveUp();
				warnRetrying(attempts);
				await resetAborterAndSleep(MIN_SLEEP_MS);
				continue;
			}
			attempts = 0;
			body = next;
			prevOffset = seekInfo.offset;
			seekInfo = undefined;
			aborter.abort();
		} else {
			const next = getContinuation(contents, true);
			if (!next) {
				if (++attempts > MAX_ATTEMPTS) return giveUp();
				warnRetrying(attempts);
				await resetAborterAndSleep(1000);
				continue;
			}
			attempts = 0;
			body = next;
			if (prev !== initialContinuation) continuations.set(prev, body.continuation);
			const offset = Number.parseInt(contents.actions?.at(-1)?.replayChatItemAction.videoOffsetTimeMsec || '-1', 10);
			const countPhrase = (len => {
				switch (len) {
					case 0: return 'no chat actions';
					case 1: return 'a chat action';
					default: return `${len} chat actions`;
				}
			})(contents.actions?.length ?? 0);
			if (offset >= prevOffset) {
				let offsetDiff = offset - prevOffset;
				if (video) {
					const shiftSec = Number.parseFloat(video.getAttribute('data-shift-sec') || '0');
					offsetDiff = offset - (video.currentTime - shiftSec) * 1e3;
				}
				sleepMs = Math.max(MIN_SLEEP_MS, (offsetDiff / playbackRate - MIN_SLEEP_MS) | 0);
				prevOffset = offset;
				logger.debug(
					`Fetched ${countPhrase} up to ${formatMilliseconds(offset)}.`,
					`Next request will be sent ${(sleepMs * 1e-3).toFixed(3)} sec after.`
				);
			} else {
				sleepMs = Infinity;
				continuations.clear();
				logger.debug(`Fetched ${countPhrase}.`);
			}
		}
		prev = body.continuation;
		await resetAborterAndSleep(sleepMs);
	}
}

/**
 * Generates the live chat actions from the response of InnerTube API.
 * @param {AbortSignal} signal signal for aborting fetching
 * @param {string} initialContinuation initial continuation token
 * @returns {AsyncGenerator<LiveChat.LiveChatItemAction[]>} empty generator
 */
export async function* getLiveChatActionsAsyncIterable(signal, initialContinuation) {
	const url = new URL('https://www.youtube.com/youtubei/v1/live_chat/get_live_chat');
	url.searchParams.set('prettyPrint', 'false');

	/** @type {ContinuationTokenContainer} */
	let body = { continuation: initialContinuation };
	/** @type { { actions?: LiveChat.LiveChatItemAction[] } } */
	let contents = { actions: [] };
	let attempts = 0;
	while (!signal.aborted && body.continuation) {
		contents = await getContentsAsync(url, body);
		yield contents.actions || [];
		const next = getContinuation(contents, false);
		if (!next) {
			if (++attempts > MAX_ATTEMPTS) return giveUp();
			warnRetrying(attempts);
			await sleep(1000);
		} else {
			attempts = 0;
			body = next;
			await sleep(MIN_SLEEP_MS);
		}
	}
}

/**
 * Fetches the livechat contents object from the given URL and continuation token.
 * @param {URL} url URL
 * @param {ContinuationTokenContainer} body continuation token container
 * @returns {Promise<any>} livechat contents object
 */
async function getContentsAsync(url, body) {
	try {
		const json = await fetchInnerTube(url, body, { auth: true });
		return json.continuationContents?.liveChatContinuation || {};
	} catch (cause) {
		logger.error('Failed to fetch continuation contents.\nCaused by:', cause);
		const c = {
			liveChatReplayContinuationData: body,
			invalidationContinuationData: body,
		};
		return { continuations: [ c ] };
	}
}

/**
 * Gets the continuation token from the livechat contents object.
 * @param {any} contents livechat contents object
 * @param {boolean} isReplay if is replay
 * @param {number} [offset] player offset (milliseconds)
 * @returns { ContinuationTokenContainer & { currentPlayerState?: { playerOffsetMs: string } } | undefined } continuation token
 */
function getContinuation(contents, isReplay, offset) {
	const c = contents?.continuations?.at(offset ? -1 : 0);
	if (!c) return undefined;
	if ('playerSeekContinuationData' in c) {
		return {
			continuation: c?.playerSeekContinuationData?.continuation,
			currentPlayerState: { playerOffsetMs: (offset || 0).toString() },
		};
	} else {
		const continuation = isReplay
			? c?.liveChatReplayContinuationData?.continuation
			: c?.invalidationContinuationData?.continuation || c?.timedContinuationData?.continuation;
		return { continuation };
	}
}

/**
 * Determines whether the map is cyclic.
 * @param {Map<any, any>} map map object
 * @returns {boolean} if the map is cyclic
 */
function isCyclicMap(map) {
	const iter = map.entries();
	const { value, done } = iter.next();
	if (done) return false;

	const [firstKey, firstVal] = value;
	let prevVal = firstVal;
	for (const [key, val] of iter) {
		if (key !== prevVal) return false;
		prevVal = val;
	}
	return prevVal === firstKey;
}

/**
 * Finds the lowest index in a sorted array where the element is greater than or equal to the target value.
 * @param {number[]} arr sorted array of numbers
 * @param {number} target the value to search for
 * @returns {number} the index of lower bound
 */
function binarySearch(arr, target) {
	let low = 0;
	let high = arr.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (arr[mid] < target) low = mid + 1;
		else high = mid;
	}
	return low;
}
