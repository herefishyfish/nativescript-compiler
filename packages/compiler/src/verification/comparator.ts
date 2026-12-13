// Behavioral equivalence comparator: aggregates network, storage, SQLite, lifecycle, events/errors,
// worker messages, and application state/checkpoints across JS and compiled traces.
import type { NormalizeOptions } from './normalizers.ts';
import type { BehavioralTrace, TraceParseError } from './protocol.ts';
import { compareEventTraces, type EventComparison } from './probes/events.ts';
import { compareLifecycleTraces, type LifecycleComparison } from './probes/lifecycle.ts';
import { compareNetworkTraces, type NetworkComparison } from './probes/network.ts';
import { compareSqliteTraces, type SqliteComparison } from './probes/sqlite.ts';
import { compareStateTraces, type StateComparison } from './probes/state.ts';
import { compareStorageTraces, type StorageComparison } from './probes/storage.ts';
import { compareWorkerTraces, type WorkerComparison } from './probes/workers.ts';

export interface BehavioralDivergenceSummary {
	channel: 'network' | 'storage' | 'sqlite' | 'lifecycle' | 'events' | 'workers' | 'state' | 'parse';
	kind: string;
	target?: string;
	detail: string;
}

export interface BehavioralComparison {
	jsTotalEvents: number;
	compiledTotalEvents: number;
	parseErrors: {
		js: TraceParseError[];
		compiled: TraceParseError[];
	};
	network: NetworkComparison;
	storage: StorageComparison;
	sqlite: SqliteComparison;
	lifecycle: LifecycleComparison;
	events: EventComparison;
	workers: WorkerComparison;
	state: StateComparison;
	divergenceCount: number;
	divergences: BehavioralDivergenceSummary[];
	ok: boolean;
}

export function compareBehavioralTraces(
	jsTrace: BehavioralTrace,
	compiledTrace: BehavioralTrace,
	opts: NormalizeOptions = {},
): BehavioralComparison {
	const network = compareNetworkTraces(jsTrace.events, compiledTrace.events, opts);
	const storage = compareStorageTraces(jsTrace.events, compiledTrace.events, opts);
	const sqlite = compareSqliteTraces(jsTrace.events, compiledTrace.events, opts);
	const lifecycle = compareLifecycleTraces(jsTrace.events, compiledTrace.events, opts);
	const events = compareEventTraces(jsTrace.events, compiledTrace.events, opts);
	const workers = compareWorkerTraces(jsTrace.events, compiledTrace.events, opts);
	const state = compareStateTraces(jsTrace.events, compiledTrace.events, opts);

	const divergences: BehavioralDivergenceSummary[] = [];
	for (const pe of jsTrace.parseErrors) {
		divergences.push({ channel: 'parse', kind: 'js-trace-parse-error', detail: `JS trace line ${pe.lineNumber}: ${pe.reason}` });
	}
	for (const pe of compiledTrace.parseErrors) {
		divergences.push({ channel: 'parse', kind: 'compiled-trace-parse-error', detail: `Compiled trace line ${pe.lineNumber}: ${pe.reason}` });
	}
	for (const d of network.divergences) divergences.push({ channel: 'network', kind: d.kind, target: d.endpoint, detail: d.detail });
	for (const d of storage.divergences) divergences.push({ channel: 'storage', kind: d.kind, target: d.key, detail: d.detail });
	for (const d of sqlite.divergences) divergences.push({ channel: 'sqlite', kind: d.kind, target: d.db, detail: d.detail });
	for (const d of lifecycle.divergences) divergences.push({ channel: 'lifecycle', kind: d.kind, target: d.screen, detail: d.detail });
	for (const d of events.divergences) divergences.push({ channel: 'events', kind: d.kind, detail: d.detail });
	for (const d of workers.divergences) divergences.push({ channel: 'workers', kind: d.kind, detail: d.detail });
	for (const d of state.divergences) divergences.push({ channel: 'state', kind: d.kind, target: d.name, detail: d.detail });

	return {
		jsTotalEvents: jsTrace.events.length,
		compiledTotalEvents: compiledTrace.events.length,
		parseErrors: {
			js: jsTrace.parseErrors,
			compiled: compiledTrace.parseErrors,
		},
		network,
		storage,
		sqlite,
		lifecycle,
		events,
		workers,
		state,
		divergenceCount: divergences.length,
		divergences,
		ok: divergences.length === 0,
	};
}
