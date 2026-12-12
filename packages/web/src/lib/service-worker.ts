import { readingSession, readOfflineSnapshot } from './offline-store';
// Response headers are not part of the browser's worker update comparison.
// Bump this policy marker whenever /sw.js needs to be reinstalled for a header change.
export const SERVICE_WORKER_URL = '/sw.js?policy=external-media-connect-v1';

export function registerServiceWorker(): void {
	if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
	window.addEventListener(
		'load',
		() => {
			const register = () => {
				const hadController = Boolean(navigator.serviceWorker.controller);
				void navigator.serviceWorker
					.register(SERVICE_WORKER_URL, { scope: '/' })
					.then((registration) => {
						let reloading = false;
						navigator.serviceWorker.addEventListener('controllerchange', () => {
							if (!hadController || reloading) return;
							reloading = true;
							window.location.reload();
						});
						const activateReady = async () => {
							const worker = registration.waiting;
							if (!worker || !navigator.onLine || document.visibilityState !== 'visible') return;

							const session = readingSession();
							if (session) {
								const status = await readOfflineSnapshot(session.userId);
								if (status.pendingCount || status.syncing || session.signal.aborted) return;
							}
							if (
								document.querySelector(
									'dialog[open], .reader-content, [role="dialog"], input:focus, textarea:focus, [contenteditable="true"]:focus',
								)
							)
								return;
							worker.postMessage('activate-ready');
						};
						const onInstalled = () => {
							const installing = registration.installing;
							installing?.addEventListener('statechange', () => {
								if (installing.state === 'installed') void activateReady().catch(() => undefined);
							});
						};
						registration.addEventListener('updatefound', onInstalled);
						onInstalled();
						void activateReady().catch(() => undefined);
						const checkForUpdate = () => {
							if (navigator.onLine)
								void registration
									.update()
									.then(activateReady)
									.catch(() => undefined);
						};
						window.addEventListener('online', checkForUpdate);
						document.addEventListener('visibilitychange', () => {
							if (document.visibilityState === 'visible') checkForUpdate();
						});
					})
					.catch(() => undefined);
			};
			if (typeof window.requestIdleCallback === 'function') {
				window.requestIdleCallback(register, { timeout: 2_000 });
			} else {
				globalThis.setTimeout(register, 1_500);
			}
		},
		{ once: true },
	);
}
