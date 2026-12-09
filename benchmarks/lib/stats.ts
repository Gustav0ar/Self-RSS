import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface BenchmarkMetric {
	name: string;
	unit: 'ms' | 'bytes' | 'count';
	median: number;
	p95: number;
	mean: number;
	min: number;
	max: number;
	samples: number;
	/** Optional auxiliary metadata (e.g. query count, payload size, etc.) */
	meta?: Record<string, number | string>;
}

export interface SuiteBenchmarkResult {
	suite: 'api' | 'web' | 'android';
	label: string;
	gitSha: string;
	timestamp: string;
	environment: Record<string, string | number>;
	metrics: BenchmarkMetric[];
}

export function percentile(sorted: readonly number[], p: number): number {
	if (sorted.length === 0) return 0;
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[index]!;
}

export function summarizeSamples(
	name: string,
	samples: readonly number[],
	unit: 'ms' | 'bytes' | 'count' = 'ms',
	meta?: Record<string, number | string>,
): BenchmarkMetric {
	const sorted = [...samples].sort((a, b) => a - b);
	const sum = sorted.reduce((acc, value) => acc + value, 0);
	const mid = Math.floor(sorted.length / 2);
	const median =
		sorted.length === 0
			? 0
			: sorted.length % 2 === 1
				? sorted[mid]!
				: (sorted[mid - 1]! + sorted[mid]!) / 2;

	return {
		name,
		unit,
		median: round3(median),
		p95: round3(percentile(sorted, 95)),
		mean: round3(sorted.length === 0 ? 0 : sum / sorted.length),
		min: round3(sorted[0] ?? 0),
		max: round3(sorted[sorted.length - 1] ?? 0),
		samples: sorted.length,
		...(meta ? { meta } : {}),
	};
}

export function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

export async function measureAsync(
	name: string,
	fn: () => Promise<void>,
	options: { warmup: number; iterations: number; meta?: Record<string, number | string> },
): Promise<BenchmarkMetric> {
	for (let i = 0; i < options.warmup; i += 1) {
		await fn();
	}
	const samples: number[] = [];
	for (let i = 0; i < options.iterations; i += 1) {
		const start = performance.now();
		await fn();
		samples.push(performance.now() - start);
	}
	return summarizeSamples(name, samples, 'ms', options.meta);
}

export function measureSync(
	name: string,
	fn: () => void,
	options: { warmup: number; iterations: number; meta?: Record<string, number | string> },
): BenchmarkMetric {
	for (let i = 0; i < options.warmup; i += 1) {
		fn();
	}
	const samples: number[] = [];
	for (let i = 0; i < options.iterations; i += 1) {
		const start = performance.now();
		fn();
		samples.push(performance.now() - start);
	}
	return summarizeSamples(name, samples, 'ms', options.meta);
}

export function writeBenchmarkResult(outPath: string, result: SuiteBenchmarkResult): void {
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, `${JSON.stringify(result, null, '\t')}\n`, 'utf8');
}

export function readBenchmarkResult(path: string): SuiteBenchmarkResult {
	return JSON.parse(readFileSync(path, 'utf8')) as SuiteBenchmarkResult;
}

export function parseArg(argv: readonly string[], flag: string): string | undefined {
	const index = argv.indexOf(flag);
	if (index >= 0 && index + 1 < argv.length) {
		return argv[index + 1];
	}
	const prefix = `${flag}=`;
	const matched = argv.find((arg) => arg.startsWith(prefix));
	return matched ? matched.slice(prefix.length) : undefined;
}

export function printMetricTable(title: string, metrics: readonly BenchmarkMetric[]): void {
	console.log(`\n=== ${title} ===`);
	console.log(
		`${'Metric'.padEnd(42)} | ${'Median'.padStart(10)} | ${'P95'.padStart(10)} | ${'Mean'.padStart(10)} | Unit`,
	);
	console.log('-'.repeat(86));
	for (const metric of metrics) {
		console.log(
			`${metric.name.padEnd(42)} | ${String(metric.median).padStart(10)} | ${String(metric.p95).padStart(10)} | ${String(metric.mean).padStart(10)} | ${metric.unit}`,
		);
	}
}
