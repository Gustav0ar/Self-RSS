import type { ChildProcess } from 'node:child_process';
import { spawnService, stopService, waitForHttp } from './service-process.js';

const children = new Set<ChildProcess>();
let shutdown: Promise<void> | undefined;

function run(name: string, args: string[]) {
	console.log(`[dev] starting ${name}: bun ${args.join(' ')}`);
	const child = spawnService('bun', args, {
		env: process.env,
		stdio: 'inherit',
	});
	children.add(child);
	return child;
}

function stopAll(signal: NodeJS.Signals = 'SIGTERM') {
	shutdown ??= Promise.all([...children].map((child) => stopService(child, signal))).then(() => {});
	return shutdown;
}

async function main() {
	process.on('SIGINT', () => stopAll('SIGINT'));
	process.on('SIGTERM', () => stopAll('SIGTERM'));

	const apiOrigin = `http://127.0.0.1:${process.env.API_PORT ?? '3000'}`;
	process.env.VITE_PROXY_TARGET ??= apiOrigin;

	const api = run('api', ['run', 'dev:api']);
	console.log('[dev] waiting for API health before starting worker');
	await waitForHttp(`${apiOrigin}/health`, api);
	if (shutdown) return shutdown;

	const worker = run('worker', ['run', 'dev:worker']);
	const web = run('web', ['run', 'dev:web']);
	const services = [api, worker, web];

	await new Promise<void>((resolve) => {
		for (const child of services) {
			child.once('exit', (code, signal) => {
				if (!shutdown) {
					console.log(
						`[dev] service exited; stopping remaining services (${signal ?? `code ${code ?? 0}`})`,
					);
					stopAll();
				}
				resolve();
			});
		}
	});

	await shutdown;
	const failed = services.find((child) => child.exitCode && child.exitCode !== 0);
	process.exit(failed?.exitCode ?? 0);
}

main().catch(async (error) => {
	console.error(error instanceof Error ? error.message : String(error));
	await stopAll();
	process.exit(1);
});
