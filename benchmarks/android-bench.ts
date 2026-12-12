import { execSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	type BenchmarkMetric,
	parseArg,
	printMetricTable,
	writeBenchmarkResult,
} from './lib/stats.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = resolve(rootDir, 'packages/android');
const defaultJavaHome = '/home/gustavo/.local/share/JetBrains/Toolbox/apps/android-studio/jbr';

function gitSha(): string {
	try {
		return execSync('git rev-parse --short HEAD', { cwd: rootDir, encoding: 'utf8' }).trim();
	} catch {
		return 'unknown';
	}
}

async function run() {
	const outPath = parseArg(process.argv, '--out');
	const label = parseArg(process.argv, '--label') ?? 'run';
	const tmpOut = resolve(rootDir, `benchmarks/results/.tmp-android-${Date.now()}.json`);

	console.log(
		`[android-bench] Running Android Robolectric + Room + Reader benchmarks (label=${label})...`,
	);
	const res = spawnSync(
		'./gradlew',
		[
			'-p',
			androidDir,
			':app:testDeviceTestUnitTest',
			'--rerun',
			'--tests',
			'com.selffeed.android.perf.AndroidPerformanceBenchmarkTest',
		],
		{
			cwd: androidDir,
			env: {
				...process.env,
				JAVA_HOME: process.env.JAVA_HOME ?? defaultJavaHome,
				SELFFEED_BENCHMARK: '1',
				SELFFEED_BENCHMARK_OUT: tmpOut,
			},
			stdio: 'inherit',
		},
	);

	if (res.status !== 0) {
		rmSync(tmpOut, { force: true });
		throw new Error(`Android benchmark Gradle task failed with exit code ${res.status}`);
	}

	const metrics = JSON.parse(readFileSync(tmpOut, 'utf8')) as BenchmarkMetric[];
	rmSync(tmpOut, { force: true });

	printMetricTable(`Android host JVM benchmark (Robolectric) (${label})`, metrics);

	const result = {
		suite: 'android' as const,
		label,
		gitSha: gitSha(),
		timestamp: new Date().toISOString(),
		environment: {
			runner: 'Robolectric',
			javaHome: process.env.JAVA_HOME ?? defaultJavaHome,
		},
		metrics,
	};

	if (outPath) {
		writeBenchmarkResult(resolve(rootDir, outPath), result);
		console.log(`[android-bench] Wrote results to ${outPath}`);
	}
}

await run();
