import { type BenchmarkMetric, readBenchmarkResult } from './lib/stats.js';

const path = process.argv[2];
if (!path) throw new Error('Pass the web benchmark output JSON path.');
const result = readBenchmarkResult(path);
if (result.suite !== 'web' || result.environment.workload !== 'reader-v3')
	throw new Error('Expected the reader-v3 web benchmark.');
const metrics = new Map(result.metrics.map((metric) => [metric.name, metric]));

function median(name: string, unit: BenchmarkMetric['unit']) {
	const metric = metrics.get(name);
	if (
		!metric ||
		metric.unit !== unit ||
		!Number.isInteger(metric.samples) ||
		metric.samples < 1 ||
		!Number.isFinite(metric.median) ||
		metric.median < 0 ||
		(unit !== 'count' && metric.median === 0)
	) {
		throw new Error(`Missing or invalid ${name} benchmark`);
	}
	return metric.median;
}

function budget(name: string, unit: BenchmarkMetric['unit'], limit: number) {
	const actual = median(name, unit);
	if (actual > limit) {
		console.error(`${name} exceeded the budget. Median ${actual} ${unit}, limit ${limit} ${unit}.`);
		process.exitCode = 1;
	}
}

budget('micro.outbox.requests20', 'count', 1);
budget('browser.startup.networkRequests', 'count', 6);
budget('browser.startup.settledRequests', 'count', 10);
if (median('browser.startup.savedPages', 'count') !== 1)
	throw new Error('Expected one background Saved page per startup.');
budget('browser.scroll.warmDetailRequests', 'count', 0);
budget('bundle.initialGzipBytes', 'bytes', 205 * 1024);
// Compare hot and cold work on the same runner so CPU speed doesn't set the threshold.
budget(
	'micro.sanitizeArticleHtml.repeat20',
	'ms',
	median('micro.sanitizeArticleHtml.cold20', 'ms') / 4,
);
budget('micro.offlineSnapshotRead250', 'ms', median('micro.offlineSnapshotReload250', 'ms') / 4);
