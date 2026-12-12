import { resolve } from 'node:path';
import { parseArg, readBenchmarkResult, type SuiteBenchmarkResult } from './lib/stats.js';

type Suite = SuiteBenchmarkResult['suite'];
const targets = {
	api: ['HTTP latency'],
	web: ['Browser elapsed time', 'Browser main-thread work'],
	android: ['Android host JVM (Robolectric)'],
} as const;

function metricGroup(suite: Suite, name: string) {
	if (suite === 'android') return targets.android[0];
	if (suite === 'api')
		return name.startsWith('http.') ? targets.api[0] : 'API subsystem diagnostics';
	if (name.startsWith('browser.')) {
		if (name.endsWith('Wall')) return targets.web[0];
		if (name.includes('MainThread')) return targets.web[1];
		return 'Browser diagnostics';
	}
	return 'Web microbenchmarks and bundle diagnostics';
}

function compareSuite(baselinePath: string, optimizedPath: string) {
	const baseline = readBenchmarkResult(baselinePath);
	const optimized = readBenchmarkResult(optimizedPath);
	const { suite } = baseline;
	if (
		suite !== optimized.suite ||
		baseline.environment.workload !== optimized.environment.workload
	) {
		throw new Error(
			'Benchmark suites or workload versions differ. Rerun both revisions with the same harness.',
		);
	}
	const candidates = new Map(optimized.metrics.map((m) => [m.name, m]));
	const groups = new Map<string, string[]>();
	const ratios = new Map<string, number[]>(targets[suite].map((group) => [group, []]));
	for (const base of baseline.metrics) {
		const opt = candidates.get(base.name);
		if (!opt || opt.unit !== base.unit)
			throw new Error(`Missing or incompatible metric: ${base.name}`);
		candidates.delete(base.name);
		const group = metricGroup(suite, base.name);
		const gated = base.unit === 'ms' ? ratios.get(group) : undefined;
		for (const sample of [base, opt]) {
			if (
				!sample.samples ||
				!Number.isFinite(sample.median) ||
				!Number.isFinite(sample.p95) ||
				(gated && sample.median <= 0)
			)
				throw new Error(`Invalid sample: ${base.name}`);
		}
		const ratio = base.median > 0 ? opt.median / base.median : undefined;
		if (gated && ratio !== undefined) gated.push(ratio);
		const delta = ratio === undefined ? 'n/a' : `${((ratio - 1) * 100).toFixed(1)}%`;
		const row = [
			base.name.padEnd(44),
			base.unit.padEnd(5),
			`${base.samples}/${opt.samples}`.padStart(9),
			`${base.median} -> ${opt.median}`.padStart(22),
			`${base.p95} -> ${opt.p95}`.padStart(22),
			delta.padStart(8),
		].join(' | ');
		const lines = groups.get(group) ?? [];
		lines.push(row);
		groups.set(group, lines);
	}

	console.log(
		`\n${suite.toUpperCase()}   ${baseline.label} (${baseline.gitSha}) -> ${optimized.label} (${optimized.gitSha})`,
	);
	if (suite === 'android')
		console.log(
			'Measure cold startup and reader frames separately on a device with StartupBenchmark.',
		);
	for (const [group, lines] of groups) {
		console.log(`\n${group}`);
		console.log(
			'Metric                                       | Unit  |   Samples |                 Median |                    P95 | Median Δ',
		);
		console.log(lines.join('\n'));
	}
	if (candidates.size) console.log('No baseline for', [...candidates.keys()].join(', '));
	for (const [group, values] of ratios) {
		if (!values.length) throw new Error(`No timings for ${group}`);
		const mean = Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);
		const passed = mean <= 0.7;
		console.log(
			`[${passed ? 'PASS' : 'FAIL'}] ${group}   ${((1 - mean) * 100).toFixed(1)}% geometric mean reduction (target 30%)`,
		);
		if (!passed) process.exitCode = 1;
	}
}

const baseline = parseArg(process.argv, '--baseline');
const optimized = parseArg(process.argv, '--optimized');
if (baseline && optimized) {
	compareSuite(resolve(baseline), resolve(optimized));
} else if (baseline || optimized) {
	throw new Error('Supply both --baseline and --optimized.');
} else {
	for (const suite of ['api', 'web', 'android']) {
		compareSuite(
			resolve(`benchmarks/results/${suite}-baseline.json`),
			resolve(`benchmarks/results/${suite}-optimized.json`),
		);
	}
}
