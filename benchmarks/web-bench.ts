import { execSync, spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { getFreePort, spawnBackground, stopProcess, waitForHttp } from '../scripts/test-env.js';
import {
	type BenchmarkMetric,
	parseArg,
	printMetricTable,
	summarizeSamples,
	writeBenchmarkResult,
} from './lib/stats.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webDir = resolve(rootDir, 'packages/web');

function gitSha(): string {
	try {
		return execSync('git rev-parse --short HEAD', { cwd: rootDir, encoding: 'utf8' }).trim();
	} catch {
		return 'unknown';
	}
}

function measureInitialBundleBytes(): BenchmarkMetric[] {
	const distDir = resolve(webDir, 'dist');
	const indexHtml = readFileSync(resolve(distDir, 'index.html'), 'utf8');
	const assetMatches = [...indexHtml.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)];
	const uniqueAssets = [...new Set(assetMatches.map((m) => m[1]!))];

	let totalRaw = 0;
	let totalGzip = 0;
	const breakdown: Record<string, number> = {};
	for (const rel of uniqueAssets) {
		const buf = readFileSync(resolve(distDir, rel.slice(1)));
		const gz = gzipSync(buf, { level: 9 }).byteLength;
		totalRaw += buf.byteLength;
		totalGzip += gz;
		breakdown[rel.split('/').pop() ?? rel] = gz;
	}

	return [
		summarizeSamples('bundle.initialGzipBytes', [totalGzip], 'bytes', {
			rawBytes: totalRaw,
			assetCount: uniqueAssets.length,
		}),
	];
}

async function run() {
	const outPath = parseArg(process.argv, '--out');
	const label = parseArg(process.argv, '--label') ?? 'run';

	console.log(`[web-bench] Building production web bundle (label=${label})...`);
	const buildRes = spawnSync('bun', ['run', '--filter', '@self-feed/web', 'build'], {
		cwd: rootDir,
		stdio: 'inherit',
	});
	if (buildRes.status !== 0) {
		throw new Error('Failed to build @self-feed/web');
	}

	const bundleMetrics = measureInitialBundleBytes();

	// Run Vitest micro benchmarks
	const microTmp = resolve(rootDir, `benchmarks/results/.tmp-web-micro-${Date.now()}.json`);
	console.log('[web-bench] Running Vitest micro benchmarks...');
	const microRes = spawnSync('bun', ['x', 'vitest', 'run', '--config', 'vitest.bench.config.ts'], {
		cwd: webDir,
		env: { ...process.env, WEB_MICRO_OUT: microTmp },
		stdio: 'inherit',
	});
	if (microRes.status !== 0) {
		throw new Error('Vitest micro benchmarks failed');
	}
	const microMetrics = JSON.parse(readFileSync(microTmp, 'utf8')) as BenchmarkMetric[];
	rmSync(microTmp, { force: true });

	// Start vite preview on a free port and run Playwright Chromium benchmarks
	const port = await getFreePort();
	const baseUrl = `http://127.0.0.1:${port}`;
	console.log(`[web-bench] Starting vite preview on ${baseUrl}...`);
	const preview = spawnBackground(
		'bun',
		['x', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
		{ cwd: webDir, stdio: 'pipe' },
	);

	const browserTmp = resolve(rootDir, `benchmarks/results/.tmp-web-browser-${Date.now()}.json`);
	let browserMetrics: BenchmarkMetric[] = [];
	try {
		await waitForHttp(baseUrl, 30_000);
		console.log('[web-bench] Running Playwright real-browser benchmarks...');
		const pwRes = spawnSync(
			'bun',
			['x', 'playwright', 'test', '--config', 'playwright.bench.config.ts'],
			{
				cwd: webDir,
				env: {
					...process.env,
					PLAYWRIGHT_BASE_URL: baseUrl,
					WEB_BROWSER_OUT: browserTmp,
				},
				stdio: 'inherit',
			},
		);
		if (pwRes.status !== 0) {
			throw new Error('Playwright web benchmarks failed');
		}
		browserMetrics = JSON.parse(readFileSync(browserTmp, 'utf8')) as BenchmarkMetric[];
		rmSync(browserTmp, { force: true });
	} finally {
		await stopProcess(preview);
	}

	const allMetrics = [...microMetrics, ...browserMetrics, ...bundleMetrics];
	printMetricTable(`Web Frontend Benchmark (${label})`, allMetrics);

	const result = {
		suite: 'web' as const,
		label,
		gitSha: gitSha(),
		timestamp: new Date().toISOString(),
		environment: {
			bun: Bun.version,
			workload: 'reader-v3',
		},
		metrics: allMetrics,
	};

	if (outPath) {
		writeBenchmarkResult(resolve(rootDir, outPath), result);
		console.log(`[web-bench] Wrote results to ${outPath}`);
	}
}

await run();
