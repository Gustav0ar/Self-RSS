import { resolve } from 'node:path';
import { type BenchmarkMetric, parseArg, readBenchmarkResult, round3 } from './lib/stats.js';

interface ComparisonRow {
	name: string;
	unit: string;
	baseline: number;
	optimized: number;
	reductionPct: number;
	speedupX: number;
}

function compareSuite(baselinePath: string, optimizedPath: string) {
	const baseline = readBenchmarkResult(baselinePath);
	const optimized = readBenchmarkResult(optimizedPath);
	const optMap = new Map<string, BenchmarkMetric>(optimized.metrics.map((m) => [m.name, m]));

	const rows: ComparisonRow[] = [];
	const latencyRatios: number[] = [];

	for (const base of baseline.metrics) {
		const opt = optMap.get(base.name);
		if (!opt) continue;
		const bVal = base.median;
		const oVal = opt.median;
		const reductionPct = bVal > 0 ? ((bVal - oVal) / bVal) * 100 : 0;
		const speedupX = oVal > 0 ? bVal / oVal : bVal === 0 ? 1 : Number.POSITIVE_INFINITY;
		rows.push({
			name: base.name,
			unit: base.unit,
			baseline: bVal,
			optimized: oVal,
			reductionPct: round3(reductionPct),
			speedupX: round3(speedupX),
		});
		if (base.unit === 'ms' && bVal > 0 && oVal > 0) {
			latencyRatios.push(oVal / bVal);
		}
	}

	const geoMeanRatio =
		latencyRatios.length > 0
			? Math.exp(
					latencyRatios.reduce((acc, ratio) => acc + Math.log(ratio), 0) / latencyRatios.length,
				)
			: 1;
	const geoReductionPct = round3((1 - geoMeanRatio) * 100);
	const geoSpeedupX = round3(1 / geoMeanRatio);

	const totalBaseMs = rows
		.filter((r) => r.unit === 'ms')
		.reduce((sum, row) => sum + row.baseline, 0);
	const totalOptMs = rows
		.filter((r) => r.unit === 'ms')
		.reduce((sum, row) => sum + row.optimized, 0);
	const totalReductionPct =
		totalBaseMs > 0 ? round3(((totalBaseMs - totalOptMs) / totalBaseMs) * 100) : 0;

	console.log(
		`\n==================== ${baseline.suite.toUpperCase()} COMPARISON ====================`,
	);
	console.log(`Baseline : ${baseline.label} (${baseline.gitSha})`);
	console.log(`Optimized: ${optimized.label} (${optimized.gitSha})`);
	console.log(
		`${'Metric'.padEnd(42)} | ${'Base'.padStart(10)} | ${'Opt'.padStart(10)} | ${'Change'.padStart(9)} | ${'Speedup'.padStart(8)}`,
	);
	console.log('-'.repeat(92));
	for (const row of rows) {
		const sign = row.reductionPct >= 0 ? '-' : '+';
		const absPct = Math.abs(row.reductionPct).toFixed(1);
		console.log(
			`${row.name.padEnd(42)} | ${`${row.baseline}${row.unit === 'ms' ? 'ms' : row.unit === 'bytes' ? 'B' : ''}`.padStart(10)} | ${`${row.optimized}${row.unit === 'ms' ? 'ms' : row.unit === 'bytes' ? 'B' : ''}`.padStart(10)} | ${`${sign}${absPct}%`.padStart(9)} | ${`${row.speedupX.toFixed(2)}x`.padStart(8)}`,
		);
	}
	console.log('-'.repeat(92));
	console.log(
		`Geometric Mean Latency Reduction: ${geoReductionPct.toFixed(1)}% faster (${geoSpeedupX.toFixed(2)}x speedup)`,
	);
	console.log(
		`Total Latency Sum: ${round3(totalBaseMs)}ms -> ${round3(totalOptMs)}ms (-${totalReductionPct.toFixed(1)}%)`,
	);

	return {
		suite: baseline.suite,
		geoReductionPct,
		geoSpeedupX,
		totalReductionPct,
		rows,
	};
}

const pairs: [string, string][] = [];
const singleBase = parseArg(process.argv, '--baseline');
const singleOpt = parseArg(process.argv, '--optimized');

if (singleBase && singleOpt) {
	pairs.push([resolve(singleBase), resolve(singleOpt)]);
} else {
	for (const suite of ['api', 'web', 'android'] as const) {
		pairs.push([
			resolve(`benchmarks/results/${suite}-baseline.json`),
			resolve(`benchmarks/results/${suite}-optimized.json`),
		]);
	}
}

let allPassed = true;
for (const [b, o] of pairs) {
	const summary = compareSuite(b, o);
	if (summary.geoReductionPct < 30) {
		allPassed = false;
		console.error(
			`[FAIL] ${summary.suite} geometric mean latency reduction (${summary.geoReductionPct}%) is below 30% target!`,
		);
	} else {
		console.log(
			`[PASS] ${summary.suite} achieved ${summary.geoReductionPct}% latency reduction (${summary.geoSpeedupX}x speedup) >= 30% target.`,
		);
	}
}

if (!allPassed) {
	process.exit(1);
}
