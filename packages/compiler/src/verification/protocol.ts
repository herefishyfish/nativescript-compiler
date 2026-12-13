// Shared behavioral trace protocol for JS, Swift (iOS), and Kotlin (Android) verification builds.
// Events are emitted on a single structured line (`NS_VERIFY_EVENT <json>` or `NS_VERIFY_CHECKPOINT <json>`)
// so both simulator unified logs / stdout and Android logcat can be parsed deterministically.

export const TRACE_PROTOCOL_VERSION = 1 as const;
export const TRACE_EVENT_PREFIX = 'NS_VERIFY_EVENT';
export const TRACE_CHECKPOINT_PREFIX = 'NS_VERIFY_CHECKPOINT';

/** Sentinel used to preserve `undefined` distinctly from `null` across JSON serialization boundaries. */
export const UNDEFINED_SENTINEL = '__NS_VERIFY_UNDEFINED__' as const;

export type TraceChannel =
	| 'network'
	| 'storage'
	| 'sqlite'
	| 'lifecycle'
	| 'event'
	| 'worker'
	| 'state'
	| 'checkpoint'
	| 'error'
	| 'navigation'
	| 'ui';

export const TRACE_CHANNELS: readonly TraceChannel[] = [
	'network',
	'storage',
	'sqlite',
	'lifecycle',
	'event',
	'worker',
	'state',
	'checkpoint',
	'error',
	'navigation',
	'ui',
] as const;

const TRACE_CHANNEL_SET: ReadonlySet<string> = new Set(TRACE_CHANNELS);

export interface TraceEvent {
	/** Protocol version (defaults to TRACE_PROTOCOL_VERSION). */
	v?: number;
	/** Monotonic per-run sequence number assigned by emitter or parser. */
	seq: number;
	/** Behavioral channel this event belongs to. */
	channel: TraceChannel;
	/** Verb or event kind within the channel (e.g. 'request', 'set', 'query', 'navigatedTo', 'checkpoint'). */
	action: string;
	/** Optional logical screen name captured by the verifier harness or app. */
	screen?: string;
	/** Optional target identifier (URL, storage key, table name, component/page, worker id, checkpoint name). */
	target?: string;
	/** Optional structured event payload. */
	payload?: unknown;
	/** Optional emitter timestamp in epoch ms (stripped during equivalence comparison). */
	timestampMs?: number;
	/** Optional metadata (e.g. causal parent seq, thread/worker id). */
	meta?: Record<string, unknown>;
}

export interface TraceParseError {
	lineNumber: number;
	raw: string;
	reason: string;
}

export interface BehavioralTrace {
	protocolVersion: number;
	build: 'js' | 'compiled';
	platform?: 'ios' | 'android';
	events: TraceEvent[];
	parseErrors: TraceParseError[];
}

/** Encodes arbitrary JS values while preserving the distinction between `undefined` and `null`, `-0`, `NaN`, and `Infinity`. */
export function encodeTraceValue(value: unknown, seen = new WeakSet<object>()): unknown {
	if (value === undefined) return UNDEFINED_SENTINEL;
	if (value === null) return null;
	if (typeof value === 'number') {
		if (Number.isNaN(value)) return '__NS_VERIFY_NAN__';
		if (value === Infinity) return '__NS_VERIFY_INF__';
		if (value === -Infinity) return '__NS_VERIFY_NEG_INF__';
		if (Object.is(value, -0)) return '__NS_VERIFY_NEG_ZERO__';
		return value;
	}
	if (typeof value === 'bigint') return `__NS_VERIFY_BIGINT__:${value.toString()}`;
	if (typeof value === 'boolean' || typeof value === 'string') return value;
	if (value instanceof Date) return { __nsType: 'Date', iso: Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString() };
	if (value instanceof Error) return { __nsType: 'Error', name: value.name, message: value.message };
	if (typeof value !== 'object') return String(value);
	if (seen.has(value)) return '__NS_VERIFY_CIRCULAR__';
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return value.map((item) => encodeTraceValue(item, seen));
		}
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			out[key] = encodeTraceValue((value as Record<string, unknown>)[key], seen);
		}
		return out;
	} finally {
		seen.delete(value);
	}
}

/** Formats a single structured trace event line suitable for iOS OSLog/stdout or Android Logcat. */
export function formatTraceEventLine(event: Omit<TraceEvent, 'v'> & { v?: number }): string {
	const wire: Record<string, unknown> = {
		v: event.v ?? TRACE_PROTOCOL_VERSION,
		seq: event.seq,
		channel: event.channel,
		action: event.action,
		...(event.screen !== undefined ? { screen: event.screen } : {}),
		...(event.target !== undefined ? { target: event.target } : {}),
		...(event.payload !== undefined ? { payload: encodeTraceValue(event.payload) } : {}),
		...(event.timestampMs !== undefined ? { timestampMs: event.timestampMs } : {}),
		...(event.meta !== undefined ? { meta: encodeTraceValue(event.meta) } : {}),
	};
	return `${TRACE_EVENT_PREFIX} ${JSON.stringify(wire)}`;
}

/** Formats a checkpoint shorthand line (`NS_VERIFY_CHECKPOINT <json>`). */
export function formatCheckpointLine(name: string, payload: unknown, seq = 0, screen?: string): string {
	const wire: Record<string, unknown> = {
		v: TRACE_PROTOCOL_VERSION,
		seq,
		name,
		...(screen ? { screen } : {}),
		payload: encodeTraceValue(payload),
	};
	return `${TRACE_CHECKPOINT_PREFIX} ${JSON.stringify(wire)}`;
}

export interface ParseTraceLogsOptions {
	build: 'js' | 'compiled';
	platform?: 'ios' | 'android';
	/** Default screen name to attach when an event does not carry one. */
	defaultScreen?: string;
}

/**
 * Extracts `NS_VERIFY_EVENT` and `NS_VERIFY_CHECKPOINT` lines from iOS unified logs, stdout/stderr, or Android logcat.
 * Malformed lines are recorded in `parseErrors` rather than silently discarded so verification fails closed when evidence is corrupted.
 */
export function parseTraceLogs(logText: string, opts: ParseTraceLogsOptions): BehavioralTrace {
	const events: TraceEvent[] = [];
	const parseErrors: TraceParseError[] = [];
	const seenWire = new Set<string>();
	const lines = logText.split(/\r?\n/);
	let nextSeq = 1;

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx];
		const eventMatch = /NS_VERIFY_EVENT\s+(\{.*)/.exec(line);
		if (eventMatch) {
			try {
				const raw = JSON.parse(eventMatch[1]) as Record<string, unknown>;
				const channel = typeof raw.channel === 'string' && TRACE_CHANNEL_SET.has(raw.channel) ? (raw.channel as TraceChannel) : null;
				const action = typeof raw.action === 'string' && raw.action.trim() ? raw.action.trim() : null;
				if (!channel || !action) {
					parseErrors.push({
						lineNumber: idx + 1,
						raw: line.slice(0, 240),
						reason: !channel ? `invalid or missing channel '${String(raw.channel ?? '')}'` : 'missing action',
					});
					continue;
				}
				// Deduplicate identical sequenced events mirrored across iOS OSLog + stderr capture.
				if (typeof raw.seq === 'number' && Number.isFinite(raw.seq) && raw.seq > 0) {
					const dedupeKey = `${raw.seq}|${channel}|${action}|${eventMatch[1].trim()}`;
					if (seenWire.has(dedupeKey)) continue;
					seenWire.add(dedupeKey);
				}
				const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) && raw.seq > 0 ? raw.seq : nextSeq;
				nextSeq = Math.max(nextSeq + 1, seq + 1);
				const screen = typeof raw.screen === 'string' && raw.screen.trim() ? raw.screen.trim() : opts.defaultScreen;
				const target = typeof raw.target === 'string' && raw.target.trim() ? raw.target.trim() : undefined;
				events.push({
					v: typeof raw.v === 'number' ? raw.v : TRACE_PROTOCOL_VERSION,
					seq,
					channel,
					action,
					...(screen ? { screen } : {}),
					...(target ? { target } : {}),
					...(Object.hasOwn(raw, 'payload') ? { payload: raw.payload } : {}),
					...(typeof raw.timestampMs === 'number' && Number.isFinite(raw.timestampMs) ? { timestampMs: raw.timestampMs } : {}),
					...(raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? { meta: raw.meta as Record<string, unknown> } : {}),
				});
			} catch (err) {
				parseErrors.push({
					lineNumber: idx + 1,
					raw: line.slice(0, 240),
					reason: `malformed NS_VERIFY_EVENT JSON: ${(err as Error).message}`,
				});
			}
			continue;
		}

		const cpMatch = /NS_VERIFY_CHECKPOINT\s+(\{.*)/.exec(line);
		if (cpMatch) {
			try {
				const raw = JSON.parse(cpMatch[1]) as Record<string, unknown>;
				const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null;
				if (!name) {
					parseErrors.push({
						lineNumber: idx + 1,
						raw: line.slice(0, 240),
						reason: 'missing checkpoint name',
					});
					continue;
				}
				const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) && raw.seq > 0 ? raw.seq : nextSeq;
				nextSeq = Math.max(nextSeq + 1, seq + 1);
				const screen = typeof raw.screen === 'string' && raw.screen.trim() ? raw.screen.trim() : opts.defaultScreen;
				events.push({
					v: typeof raw.v === 'number' ? raw.v : TRACE_PROTOCOL_VERSION,
					seq,
					channel: 'checkpoint',
					action: 'checkpoint',
					target: name,
					...(screen ? { screen } : {}),
					...(Object.hasOwn(raw, 'payload') ? { payload: raw.payload } : {}),
					...(typeof raw.timestampMs === 'number' && Number.isFinite(raw.timestampMs) ? { timestampMs: raw.timestampMs } : {}),
				});
			} catch (err) {
				parseErrors.push({
					lineNumber: idx + 1,
					raw: line.slice(0, 240),
					reason: `malformed NS_VERIFY_CHECKPOINT JSON: ${(err as Error).message}`,
				});
			}
		}
	}

	return {
		protocolVersion: TRACE_PROTOCOL_VERSION,
		build: opts.build,
		...(opts.platform ? { platform: opts.platform } : {}),
		events,
		parseErrors,
	};
}

/** Merges multiple trace fragments (e.g. per-screen captures) into a single ordered trace. */
export function mergeBehavioralTraces(build: 'js' | 'compiled', traces: readonly BehavioralTrace[], platform?: 'ios' | 'android'): BehavioralTrace {
	const events: TraceEvent[] = [];
	const parseErrors: TraceParseError[] = [];
	let seq = 1;
	for (const t of traces) {
		for (const ev of t.events) {
			events.push({ ...ev, seq: seq++ });
		}
		parseErrors.push(...t.parseErrors);
	}
	return {
		protocolVersion: TRACE_PROTOCOL_VERSION,
		build,
		...(platform ? { platform } : {}),
		events,
		parseErrors,
	};
}
