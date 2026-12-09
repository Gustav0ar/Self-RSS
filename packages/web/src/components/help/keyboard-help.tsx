import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from '@/components/ui/dialog';
import { usePreferences } from '@/hooks/queries';
import { canUseAppShortcut } from '@/lib/keyboard-shortcuts';

interface ShortcutRow {
	keys: string[];
	label: string;
	hint?: string;
}

const SHORTCUTS: ShortcutRow[] = [
	{ keys: ['j'], label: 'Next article', hint: 'ArrowDown also works' },
	{ keys: ['k'], label: 'Previous article', hint: 'ArrowUp also works' },
	{ keys: ['m'], label: 'Toggle read / unread' },
	{ keys: ['s'], label: 'Save / unsave article' },
	{ keys: ['v'], label: 'Open original article' },
	{ keys: ['r'], label: 'Refresh feeds' },
	{ keys: ['Enter'], label: 'Focus the selected article' },
	{ keys: ['/'], label: 'Focus the search bar' },
	{ keys: ['?'], label: 'Show this help' },
	{ keys: ['Esc'], label: 'Close dialogs and panels' },
];

export function KeyboardHelp({
	initialOpen = false,
	onClose,
}: {
	initialOpen?: boolean;
	onClose?: () => void;
} = {}) {
	const [open, setOpen] = useState(initialOpen);
	const shortcutsEnabled = usePreferences().data?.keyboardShortcutsEnabled ?? true;

	useEffect(() => {
		if (!shortcutsEnabled) return;
		function handleKey(event: KeyboardEvent) {
			if (event.key === '?' && canUseAppShortcut(event)) {
				event.preventDefault();
				setOpen(true);
			}
		}

		window.addEventListener('keydown', handleKey);
		return () => window.removeEventListener('keydown', handleKey);
	}, [shortcutsEnabled]);

	if (!open) return null;

	const close = () => {
		setOpen(false);
		onClose?.();
	};

	return createPortal(
		<Dialog
			onClose={close}
			ariaLabel="Keyboard shortcuts"
			className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-950/60 px-4 py-6"
			panelClassName="surface-card motion-scale w-full max-w-lg rounded-[1.75rem] p-6 shadow-2xl sm:p-7"
		>
			<div className="mb-5 flex items-start justify-between gap-4">
				<div>
					<p className="text-[11px] font-medium uppercase tracking-[0.24em] text-muted-foreground">
						Keyboard
					</p>
					<h2 className="mt-1 text-xl font-semibold tracking-tight">Shortcuts</h2>
					<p className="mt-2 text-sm leading-6 text-muted-foreground">
						Move through articles without leaving the keyboard.
					</p>
				</div>
				<button
					type="button"
					onClick={close}
					className="inline-flex h-10 w-10 items-center justify-center rounded-2xl text-muted-foreground hover:bg-accent hover:text-foreground"
					aria-label="Close"
				>
					<X className="h-4 w-4" />
				</button>
			</div>

			<dl className="divide-y divide-border/70">
				{SHORTCUTS.map((row) => (
					<div key={row.label} className="flex items-center justify-between gap-3 py-2.5 text-sm">
						<dt className="min-w-0 flex-1">
							<p className="font-medium text-foreground">{row.label}</p>
							{row.hint ? <p className="mt-0.5 text-xs text-muted-foreground">{row.hint}</p> : null}
						</dt>
						<dd className="flex shrink-0 items-center gap-1">
							{row.keys.map((key) => (
								<kbd
									key={key}
									className="inline-flex h-7 min-w-[1.75rem] items-center justify-center rounded-md border border-border bg-background/60 px-2 font-mono text-xs text-foreground"
								>
									{key}
								</kbd>
							))}
						</dd>
					</div>
				))}
			</dl>
		</Dialog>,
		document.body,
	);
}
