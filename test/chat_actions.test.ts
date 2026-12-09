// `chat_actions.mjs` reaches YouTube through `innertube.mjs`, whose module scope
// reads `location` and `sessionStorage`, so the module is loaded the way
// `dependent_startup.test.ts` loads its sources: the import lines are stripped and
// the network and timer bindings are supplied.
//
// The sleep durations are asserted because the wait between requests is this module's
// only backpressure against InnerTube. The fake sleep keeps the two rules the
// generators rely on: a sleep on an already aborted signal resolves at once, and a
// non-finite duration never resolves on its own, which is how the replay generator
// parks itself. Everything is driven by explicit `next()` calls, since a generator
// only computes the next token and wait after its batch has been consumed.
import './_globals.ts';

import { assert, assertEquals } from '@std/assert';

const sourceRoot = new URL(Deno.args[0] ?? '../', import.meta.url);
const source = Deno.readTextFileSync(new URL('src/modules/chat_actions.mjs', sourceRoot))
	.replace(/^import .*;?\r?\n/gm, '')
	.replace(/^export /gm, '');

const MIN_SLEEP_MS = 250;
const RETRY_SLEEP_MS = 1000;
const MAX_ATTEMPTS = 10;
/** Turns a regression to unbounded polling into a failed assertion, not a hung test. */
const REQUEST_CAP = 8;

/** One InnerTube reply; an `Error` stands in for a request that never got a payload. */
type Reply = Record<string, unknown> | Error;

/** A continuations entry carrying none of the data keys, which ends the fetching. */
const EXHAUSTED = {};
const replayCont = (continuation: string) => ({ liveChatReplayContinuationData: { continuation } });
const seekCont = (continuation: string) => ({ playerSeekContinuationData: { continuation } });

/** The ids a live batch carries. */
const ids = (batch: readonly unknown[]) => batch.map(a => (a as { addChatItemAction?: { item: { id: string } } }).addChatItemAction?.item.id);
/** The offsets a replay batch carries. */
const offsets = (batch: readonly unknown[]) => batch.map(a => +(a as { replayChatItemAction: { videoOffsetTimeMsec: string } }).replayChatItemAction.videoOffsetTimeMsec);

function replayReply(batchOffsets: readonly number[], ...continuations: Record<string, unknown>[]) {
	return {
		continuationContents: {
			liveChatContinuation: {
				actions: batchOffsets.map(offset => ({
					replayChatItemAction: {
						videoOffsetTimeMsec: `${offset}`,
						actions: [{ addChatItemAction: { item: { id: `m${offset}` } } }],
					},
				})),
				continuations,
			},
		},
	};
}

function liveReply(actions: readonly Record<string, unknown>[], ...continuations: Record<string, unknown>[]) {
	return { continuationContents: { liveChatContinuation: { actions, continuations } } };
}

function fixture(script: readonly Reply[] = [], requestCap = REQUEST_CAP) {
	const aborter = new AbortController();
	const requests: Record<string, unknown>[] = [];
	const slept: number[] = [];
	const logs = { debug: [] as unknown[][], warn: [] as unknown[][], error: [] as unknown[][] };
	const logger = {
		debug: (...args: unknown[]) => logs.debug.push(args),
		info: () => {},
		warn: (...args: unknown[]) => logs.warn.push(args),
		error: (...args: unknown[]) => logs.error.push(args),
	};
	const sleep = (ms: number, { signal }: { signal?: AbortSignal } = {}) => {
		slept.push(ms);
		const { promise, resolve } = Promise.withResolvers<void>();
		if (signal?.aborted || Number.isFinite(ms)) resolve();
		else signal?.addEventListener('abort', () => resolve(), { once: true });
		return promise;
	};
	const fetchInnerTube = async (_url: URL, body: Record<string, unknown>) => {
		requests.push(structuredClone(body));
		// The last reply repeats, so an unplanned extra round shows up as a repeated
		// token; past the cap the abort ends the generator instead of letting a
		// regression to unbounded polling exhaust the test process.
		if (requests.length > requestCap) aborter.abort();
		const reply = requests.length <= script.length ? script[requests.length - 1] : EXHAUSTED;
		if (reply instanceof Error) throw reply;
		return reply;
	};

	const loaded = new Function(
		'logger', 'fetchInnerTube', 'formatMilliseconds', 'sleep',
		`${source}\nreturn { ReplayActionBuffer, getLiveChatActionsAsyncIterable, getReplayChatActionsAsyncIterable };`,
	)(logger, fetchInnerTube, (ms: number) => `${ms}ms`, sleep);

	return {
		signal: aborter.signal,
		abort: () => aborter.abort(),
		requests,
		/** The continuation token of each request, in order. */
		tokens: () => requests.map(r => `${r.continuation}`),
		slept,
		logs,
		seek: (offset: number) => aborter.signal.dispatchEvent(new CustomEvent('ytlcf-seek:nonce', { detail: { offset } })),
		rate: (playbackRate: number) => aborter.signal.dispatchEvent(new CustomEvent('ytlcf-ratechange:nonce', { detail: { rate: playbackRate } })),
		...loaded,
	};
}

/** Consumes a generator until it ends, failing rather than hanging if it does not. */
async function drain(generator: AsyncGenerator<unknown[]>, cap = 12) {
	const batches: unknown[][] = [];
	for (let i = 0; i < cap; i++) {
		const { value, done } = await generator.next();
		if (done) return { batches, done, returned: value };
		batches.push(value);
	}
	return { batches, done: false, returned: undefined };
}

Deno.test('the buffer hands out the actions between the last offset and the current one', () => {
	const f = fixture();
	const buffer = new f.ReplayActionBuffer();
	// Deliberately out of order: the offsets are sorted as they are recorded.
	buffer.pushActions([
		{ replayChatItemAction: { videoOffsetTimeMsec: '3000', actions: [{ addChatItemAction: { item: { id: 'c' } } }] } },
		{ replayChatItemAction: { videoOffsetTimeMsec: '1000', actions: [{ addChatItemAction: { item: { id: 'a' } } }] } },
		{ replayChatItemAction: { videoOffsetTimeMsec: '2000', actions: [{ addChatItemAction: { item: { id: 'b' } } }] } },
	]);
	assertEquals(buffer.size, 3);

	assertEquals(ids(buffer.getPendingActions(2500)), ['a', 'b']);
	assertEquals(buffer.getPendingActions(2500), [], 'an offset already handed out must not be handed out twice');
	assertEquals(ids(buffer.getPendingActions(3000)), ['c']);
});

Deno.test('the buffer replays the preceding second after the offset moves backwards', () => {
	const f = fixture();
	const buffer = new f.ReplayActionBuffer();
	buffer.pushActions([1500, 2500, 3000].map(offset => ({
		replayChatItemAction: { videoOffsetTimeMsec: `${offset}`, actions: [{ addChatItemAction: { item: { id: `m${offset}` } } }] },
	})));
	buffer.getPendingActions(5000);

	// The backwards seek drops the offset by a second of margin, so an action slightly
	// ahead of the new position is not lost without replaying everything before it.
	assertEquals(ids(buffer.getPendingActions(3000)), ['m2500', 'm3000']);
});

Deno.test('the buffer sizes itself by offsets, and clear forgets the offsets and the window alike', () => {
	const f = fixture();
	const buffer = new f.ReplayActionBuffer();
	const batch = {
		replayChatItemAction: {
			videoOffsetTimeMsec: '1000',
			actions: [
				{ addChatItemAction: { item: { id: 'a' } } },
				{ addChatItemAction: { item: { id: 'b' } } },
			],
		},
	};
	buffer.pushActions([batch, batch]);
	assertEquals(buffer.size, 1, 'two actions sharing one offset are one entry');
	assertEquals(ids(buffer.getPendingActions(1000)), ['a', 'b']);

	buffer.clear();
	buffer.pushActions([batch]);
	assertEquals(ids(buffer.getPendingActions(1000)), ['a', 'b'], 'the last offset is reset too');
	buffer.clear();
	assertEquals(buffer.size, 0);
	assertEquals(buffer.getPendingActions(1000), []);
});

Deno.test('live chat requests each continuation token in turn', async () => {
	const f = fixture([
		liveReply([{ addChatItemAction: { item: { id: 'a' } } }], { invalidationContinuationData: { continuation: 't2' } }),
		liveReply([{ addChatItemAction: { item: { id: 'b' } } }], { timedContinuationData: { continuation: 't3' } }),
		liveReply([], EXHAUSTED),
	]);
	const { batches, done } = await drain(f.getLiveChatActionsAsyncIterable(f.signal, 't1'));
	// A reply without a usable token is still a batch, then the loop rechecks and ends.
	assertEquals(batches.map(ids), [['a'], ['b'], []]);
	assertEquals(f.tokens(), ['t1', 't2', 't3']);
	assertEquals(f.slept, [MIN_SLEEP_MS, MIN_SLEEP_MS, MIN_SLEEP_MS]);
	assertEquals(done, true);
	assertEquals(f.logs.warn.length, 0);
});

Deno.test('a reply whose continuations array is empty counts as no continuation token', async () => {
	// An empty array must not read as an exhausted chat: it takes the same retried
	// branch as a reply without any continuations at all.
	const f = fixture([
		liveReply([{ addChatItemAction: { item: { id: 'a' } } }]),
		liveReply([], EXHAUSTED),
	]);
	const { batches, done } = await drain(f.getLiveChatActionsAsyncIterable(f.signal, 't1'));
	assertEquals(batches.map(ids), [['a'], []]);
	assertEquals(f.tokens(), ['t1', 't1']);
	assertEquals(f.slept, [RETRY_SLEEP_MS, MIN_SLEEP_MS]);
	assertEquals(f.logs.warn.length, 1);
	assertEquals(done, true);
});

Deno.test('a reply with no continuation object keeps its token and waits a second', async () => {
	// A finished live chat and a reshaped reply both land here: the payload arrives, so
	// nothing counts as a failed request, and the same token has to be kept.
	const f = fixture([{}, {}, liveReply([], EXHAUSTED)]);
	const { batches, done } = await drain(f.getLiveChatActionsAsyncIterable(f.signal, 't1'));
	assertEquals(f.tokens(), ['t1', 't1', 't1']);
	assertEquals(f.slept, [RETRY_SLEEP_MS, RETRY_SLEEP_MS, MIN_SLEEP_MS]);
	assertEquals(f.logs.warn.length, 2);
	assertEquals(f.logs.error.length, 0);
	assertEquals(batches.length, 3);
	assertEquals(done, true);
});

Deno.test('a failed request keeps its token and retries at the poll interval', async () => {
	const f = fixture([
		new Error('Request failed: 500 Internal Server Error'),
		liveReply([], EXHAUSTED),
	]);
	await drain(f.getLiveChatActionsAsyncIterable(f.signal, 't1'));
	assertEquals(f.tokens(), ['t1', 't1']);
	assertEquals(f.slept, [MIN_SLEEP_MS, MIN_SLEEP_MS]);
	assertEquals(f.logs.error.length, 1);
	assertEquals(f.logs.warn.length, 0, 'a failed fetch is already logged as an error');
});

Deno.test('aborting the signal ends live chat without another request', async () => {
	const f = fixture([
		liveReply([{ addChatItemAction: { item: { id: 'a' } } }], { invalidationContinuationData: { continuation: 't2' } }),
		liveReply([], EXHAUSTED),
	]);
	const generator = f.getLiveChatActionsAsyncIterable(f.signal, 't1');
	assertEquals((await generator.next()).done, false);
	f.abort();
	assertEquals((await generator.next()).done, true);
	assertEquals(f.tokens(), ['t1']);
});

Deno.test('replay chat waits out the fetched offset distance to stay ahead of playback', async () => {
	const f = fixture([
		replayReply([5000], replayCont('t2')),
		replayReply([9000], EXHAUSTED),
	]);
	const { batches, done } = await drain(f.getReplayChatActionsAsyncIterable(f.signal, 't1', 'nonce'));
	assertEquals(batches.map(offsets), [[5000], [9000]]);
	assertEquals(f.tokens(), ['t1', 't2']);
	// Each wait is the distance just fetched minus the minimum already spent.
	assertEquals(f.slept, [5000 - MIN_SLEEP_MS, 4000 - MIN_SLEEP_MS]);
	assertEquals(done, true);
});

Deno.test('replay chat divides every wait by the current playback rate', async () => {
	const f = fixture([
		replayReply([5000], replayCont('t2')),
		replayReply([9000], EXHAUSTED),
	]);
	const generator = f.getReplayChatActionsAsyncIterable(f.signal, 't1', 'nonce');
	await generator.next();
	f.rate(4);
	await drain(generator);
	// The rate applies to the waits that follow it, which is what keeps a 4x player
	// from lapping the chat it is playing.
	assertEquals(f.slept, [5000 / 4 - MIN_SLEEP_MS, 4000 / 4 - MIN_SLEEP_MS]);
});

Deno.test('replay chat parks when the offset moves backwards, and a seek releases it', async () => {
	const f = fixture([
		replayReply([5000], replayCont('t2')),
		replayReply([4000], replayCont('t3')),
		replayReply([6000], EXHAUSTED),
	]);
	const generator = f.getReplayChatActionsAsyncIterable(f.signal, 't1', 'nonce');
	await generator.next();
	await generator.next();

	// A reply that fetched nothing beyond the last offset parks the generator with an
	// infinite wait instead of re-requesting, so the player has to move first.
	const parked = generator.next();
	for (let i = 0; i < 20; i++) await Promise.resolve();
	assertEquals(f.slept, [5000 - MIN_SLEEP_MS, Infinity]);
	assertEquals(f.tokens(), ['t1', 't2'], 'parking must not send another request');

	// The seek aborts the parked sleep and re-enters the fetch loop from the token
	// already held.
	f.seek(6000);
	assertEquals(offsets((await parked).value ?? []), [6000]);
	assertEquals(f.tokens(), ['t1', 't2', 't3']);
});

Deno.test('replay chat stops when the continuation tokens form a cycle', async () => {
	const f = fixture([
		replayReply([1000], replayCont('t1')),
		replayReply([2000], replayCont('t2')),
		replayReply([3000], replayCont('t1')),
	]);
	const { batches, done, returned } = await drain(f.getReplayChatActionsAsyncIterable(f.signal, 't0', 'nonce'));
	assertEquals(batches.map(offsets), [[1000], [2000], [3000]]);
	// The cycle is caught instead of the mapped token being requested a fourth time.
	assertEquals(f.tokens(), ['t0', 't1', 't2']);
	assertEquals(returned, []);
	assert(done);
});

Deno.test('a seek switches replay chat to the seek continuation and carries its offset', async () => {
	const f = fixture([
		replayReply([1000], replayCont('ignored'), seekCont('seek')),
		replayReply([5000], EXHAUSTED),
	]);
	const generator = f.getReplayChatActionsAsyncIterable(f.signal, 't1', 'nonce');
	await generator.next();
	f.seek(1234);
	await drain(generator);

	// The seek is applied to the reply already fetched, whose seek entry wins over the
	// replay one, and that token then carries the requested offset to the next request.
	assertEquals(f.tokens(), ['t1', 'seek']);
	assertEquals(f.requests[1].currentPlayerState, { playerOffsetMs: '1234' });
});

Deno.test('replay chat without a continuation token warns and keeps its token', async () => {
	const f = fixture([{}, replayReply([1000], EXHAUSTED)]);
	const { batches, done } = await drain(f.getReplayChatActionsAsyncIterable(f.signal, 't1', 'nonce'));
	assertEquals(f.tokens(), ['t1', 't1']);
	assertEquals(f.slept, [RETRY_SLEEP_MS, 1000 - MIN_SLEEP_MS]);
	assertEquals(f.logs.warn.length, 1);
	// A reply with no actions is not yielded at all.
	assertEquals(batches.length, 1);
	assertEquals(done, true);
});

Deno.test('live chat gives up instead of polling forever without a continuation token', async () => {
	// The retries stay at the poll interval and stop at the attempt cap, so a reply that
	// never carries a token cannot keep hitting InnerTube with the same token.
	const replies = Array.from({ length: MAX_ATTEMPTS + 1 }, () => ({}));
	const f = fixture(replies, MAX_ATTEMPTS + 1);
	const { batches, done } = await drain(f.getLiveChatActionsAsyncIterable(f.signal, 't1'), MAX_ATTEMPTS + 2);
	assertEquals(f.tokens(), Array(MAX_ATTEMPTS + 1).fill('t1'));
	assertEquals(f.slept, Array(MAX_ATTEMPTS).fill(RETRY_SLEEP_MS), 'the attempt that gives up does not sleep');
	assertEquals(f.logs.warn.length, MAX_ATTEMPTS);
	assertEquals(f.logs.error.length, 1);
	assertEquals(batches.length, MAX_ATTEMPTS + 1);
	assertEquals(done, true);
});
