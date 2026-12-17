import { KeyRound, Monitor, MonitorSmartphone, Moon, Settings, ShieldX, Sun } from 'lucide-react';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { QueryFailure } from '@/components/query-failure';
import { Dialog } from '@/components/ui/dialog';
import {
	useAuthSessions,
	usePreferences,
	useRevokeAuthSession,
	useUpdatePreferences,
} from '@/hooks/queries';
import {
	normalizeThemePreference,
	usePreferenceSaveQueue,
} from '@/hooks/queries/preferences-hooks';
import {
	ACCENT_COLOR_OPTIONS,
	FONT_FAMILY_OPTIONS,
	normalizeAccentColor,
	normalizeAutoMarkReadPreference,
} from '@/lib/preferences';
import { cn } from '@/lib/utils';
import { useAuth } from '@/providers/auth';
import { useTheme } from '@/providers/theme';
import { ReadingSettingsPanel } from './reading-settings';

export function PreferencesPanel({ initialOpen = false }: { initialOpen?: boolean } = {}) {
	const {
		data: prefs,
		error: preferencesError,
		isError: preferencesFailed,
		isFetching: preferencesFetching,
		isLoading,
		refetch: refetchPreferences,
	} = usePreferences();
	const revokeSession = useRevokeAuthSession();
	const updatePreferences = useUpdatePreferences();
	const { setTheme } = useTheme();
	const {
		closePanel,
		closeRequested,
		draftPreferences: draftPrefs,
		handleChange,
		isOpen,
		openPanel,
		retrySave,
		revertChanges,
		savePhase,
	} = usePreferenceSaveQueue(prefs, setTheme, updatePreferences, initialOpen);
	const {
		data: sessions,
		error: sessionsError,
		isError: sessionsFailed,
		isFetching: sessionsFetching,
		isLoading: sessionsLoading,
		refetch: refetchSessions,
	} = useAuthSessions(isOpen);
	const sessionList = sessions ?? [];
	const titleId = useId();

	const fontOptions = useMemo(() => {
		if (
			!draftPrefs?.fontFamily ||
			FONT_FAMILY_OPTIONS.some((option) => option.value === draftPrefs.fontFamily)
		) {
			return FONT_FAMILY_OPTIONS;
		}

		return [...FONT_FAMILY_OPTIONS, { label: draftPrefs.fontFamily, value: draftPrefs.fontFamily }];
	}, [draftPrefs?.fontFamily]);

	if (!isOpen) {
		return (
			<button
				type="button"
				onClick={openPanel}
				className="inline-flex h-10 w-10 items-center justify-center rounded-2xl text-muted-foreground hover:bg-accent hover:text-accent-foreground"
				aria-label="Preferences"
			>
				<Settings className="h-4 w-4" />
			</button>
		);
	}

	if (isLoading && !draftPrefs) {
		return createPortal(
			<Dialog
				onClose={closePanel}
				ariaLabel="Preferences"
				className="fixed inset-0 z-[200] overflow-y-auto bg-slate-950/60 px-4 py-6"
				panelClassName="surface-card motion-scale mx-auto w-full max-w-2xl rounded-[1.75rem] p-6 shadow-2xl sm:p-7"
			>
				<div className="p-4 text-sm text-muted-foreground">Loading...</div>
			</Dialog>,
			document.body,
		);
	}

	if (preferencesFailed && !draftPrefs) {
		return createPortal(
			<Dialog
				onClose={closePanel}
				ariaLabel="Preferences"
				className="fixed inset-0 z-[200] overflow-y-auto bg-slate-950/60 px-4 py-6"
				panelClassName="surface-card motion-scale mx-auto w-full max-w-2xl rounded-[1.75rem] p-6 shadow-2xl sm:p-7"
			>
				<QueryFailure
					title="Could not load preferences"
					error={preferencesError}
					onRetry={() => void refetchPreferences()}
					isRetrying={preferencesFetching}
				/>
			</Dialog>,
			document.body,
		);
	}

	if (!draftPrefs) {
		return createPortal(
			<Dialog
				onClose={closePanel}
				ariaLabel="Preferences"
				className="fixed inset-0 z-[200] overflow-y-auto bg-slate-950/60 px-4 py-6"
				panelClassName="surface-card motion-scale mx-auto w-full max-w-2xl rounded-[1.75rem] p-6 shadow-2xl sm:p-7"
			>
				<div className="p-4 text-sm text-muted-foreground">Loading...</div>
			</Dialog>,
			document.body,
		);
	}

	const saveStatus =
		savePhase === 'debounced'
			? 'Saving shortly'
			: savePhase === 'saving'
				? 'Saving...'
				: savePhase === 'retrying'
					? 'Retrying...'
					: savePhase === 'failed'
						? 'Changes not saved'
						: 'Saved';

	return createPortal(
		<Dialog
			onClose={closePanel}
			ariaLabelledBy={titleId}
			className="fixed inset-0 z-[200] overflow-y-auto bg-slate-950/60 px-4 py-6"
			panelClassName="surface-card motion-scale mx-auto w-full max-w-2xl rounded-[1.75rem] p-6 shadow-2xl sm:p-7"
		>
			<div className="mb-6 flex items-start justify-between gap-4">
				<div>
					<p className="text-[11px] font-medium uppercase tracking-[0.24em] text-muted-foreground">
						Reader preferences
					</p>
					<h2 id={titleId} className="mt-1 text-xl font-semibold tracking-tight">
						Preferences
					</h2>
					<p className="mt-2 text-sm leading-6 text-muted-foreground">
						Adjust the look and reading behavior of your workspace.
					</p>
					<p
						className={cn(
							'mt-1 text-xs',
							savePhase === 'failed' ? 'text-red-500' : 'text-muted-foreground',
						)}
						aria-live="polite"
					>
						{saveStatus}
					</p>
					{savePhase === 'failed' ? (
						<div className="mt-2 flex flex-wrap gap-2" role="alert">
							<button
								type="button"
								onClick={retrySave}
								className="rounded-full border border-border px-3 py-1.5 text-xs font-medium hover:bg-accent"
							>
								Retry save
							</button>
							<button
								type="button"
								onClick={revertChanges}
								className="rounded-full px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
							>
								Revert changes
							</button>
						</div>
					) : null}
				</div>
				<button
					type="button"
					onClick={closePanel}
					disabled={closeRequested}
					className="inline-flex h-10 items-center justify-center rounded-2xl px-4 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
				>
					{closeRequested ? 'Saving and closing...' : 'Close'}
				</button>
			</div>

			{preferencesFailed ? (
				<QueryFailure
					title="Preferences could not be refreshed"
					error={preferencesError}
					description="Showing your last available settings. Try refreshing them again."
					onRetry={() => void refetchPreferences()}
					isRetrying={preferencesFetching}
					compact
					className="mb-5"
				/>
			) : null}

			<div className="grid gap-5 md:grid-cols-2">
				<section className="surface-muted rounded-[1.5rem] p-5">
					<label htmlFor="pref-theme" className="block text-sm font-medium">
						Theme
					</label>
					<div className="mt-3 grid grid-cols-3 gap-2">
						<ThemeChoice
							label="Light"
							icon={<Sun className="h-4 w-4" />}
							active={draftPrefs.theme === 'light'}
							onClick={() => handleChange('theme', 'light')}
						/>
						<ThemeChoice
							label="Dark"
							icon={<Moon className="h-4 w-4" />}
							active={draftPrefs.theme === 'dark'}
							onClick={() => handleChange('theme', 'dark')}
						/>
						<ThemeChoice
							label="System"
							icon={<Monitor className="h-4 w-4" />}
							active={draftPrefs.theme === 'system'}
							onClick={() => handleChange('theme', 'system')}
						/>
					</div>
					<select
						id="pref-theme"
						value={normalizeThemePreference(draftPrefs.theme)}
						onChange={(e) => handleChange('theme', e.target.value)}
						className="sr-only"
					>
						<option value="system">System</option>
						<option value="light">Light</option>
						<option value="dark">Dark</option>
					</select>
				</section>

				<section className="surface-muted rounded-[1.5rem] p-5">
					<fieldset>
						<legend className="block text-sm font-medium">Accent color</legend>
						<p className="mt-1 text-xs text-muted-foreground">
							Tints buttons, links, and the focus ring.
						</p>
						<div className="mt-4 grid grid-cols-6 gap-2">
							{ACCENT_COLOR_OPTIONS.map((option) => {
								const isActive = normalizeAccentColor(draftPrefs.accentColor) === option.value;
								return (
									<label
										key={option.value}
										className={cn(
											'relative flex h-10 cursor-pointer items-center justify-center rounded-2xl border transition-transform',
											isActive
												? 'scale-105 border-foreground/40 shadow-lg shadow-primary/20'
												: 'border-border/60 hover:scale-105',
										)}
										style={{
											background: `linear-gradient(135deg, ${option.light} 0%, ${option.dark} 100%)`,
										}}
										title={option.value}
									>
										<input
											type="radio"
											name="accent-color"
											value={option.value}
											checked={isActive}
											onChange={() => handleChange('accentColor', option.value)}
											className="sr-only"
											aria-label={option.value}
										/>
										{isActive ? (
											<span className="h-2 w-2 rounded-full bg-white shadow" aria-hidden="true" />
										) : null}
									</label>
								);
							})}
						</div>
					</fieldset>
				</section>

				<section className="surface-muted rounded-[1.5rem] p-5">
					<label htmlFor="pref-font" className="block text-sm font-medium">
						Font Family
					</label>
					<select
						id="pref-font"
						value={draftPrefs.fontFamily}
						onChange={(e) => handleChange('fontFamily', e.target.value)}
						className="input-surface mt-3 h-12 w-full rounded-2xl px-4 text-sm outline-none"
					>
						{fontOptions.map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</select>
				</section>

				<section className="surface-muted rounded-[1.5rem] p-5">
					<label htmlFor="pref-text-size" className="block text-sm font-medium">
						Text Size: {draftPrefs.textSize}px
					</label>
					<input
						id="pref-text-size"
						type="range"
						min={12}
						max={24}
						value={draftPrefs.textSize}
						onChange={(e) => handleChange('textSize', Number(e.target.value))}
						className="mt-4 w-full"
					/>
				</section>

				<section className="surface-muted rounded-[1.5rem] p-5">
					<label htmlFor="pref-density" className="block text-sm font-medium">
						Density
					</label>
					<select
						id="pref-density"
						value={draftPrefs.density}
						onChange={(e) => handleChange('density', e.target.value)}
						className="input-surface mt-3 h-12 w-full rounded-2xl px-4 text-sm outline-none"
					>
						<option value="comfortable">Comfortable</option>
						<option value="compact">Compact</option>
					</select>
				</section>

				<section className="surface-muted rounded-[1.5rem] p-5">
					<label htmlFor="pref-sort" className="block text-sm font-medium">
						Default Sort
					</label>
					<select
						id="pref-sort"
						value={draftPrefs.defaultSort}
						onChange={(e) => handleChange('defaultSort', e.target.value)}
						className="input-surface mt-3 h-12 w-full rounded-2xl px-4 text-sm outline-none"
					>
						<option value="latest">Newest First</option>
						<option value="oldest">Oldest First</option>
					</select>
				</section>

				<ReadingSettingsPanel
					settings={draftPrefs.reading}
					onChange={(value) => handleChange('reading', value)}
				/>
				<section className="surface-muted rounded-[1.5rem] p-5">
					<p className="block text-sm font-medium">Reading options</p>
					<div className="mt-4 space-y-3">
						<ToggleRow
							label="Hide read articles"
							checked={draftPrefs.hideRead}
							onChange={(checked) => handleChange('hideRead', checked)}
						/>
						<ToggleRow
							label="Enable keyboard shortcuts"
							checked={draftPrefs.keyboardShortcutsEnabled}
							onChange={(checked) => handleChange('keyboardShortcutsEnabled', checked)}
						/>
					</div>
				</section>

				<section className="surface-muted rounded-[1.5rem] p-5">
					<label htmlFor="pref-auto-mark" className="block text-sm font-medium">
						Auto-mark as read
					</label>
					<select
						id="pref-auto-mark"
						value={normalizeAutoMarkReadPreference(draftPrefs.autoMarkReadMode)}
						onChange={(e) => handleChange('autoMarkReadMode', e.target.value)}
						className="input-surface mt-3 h-12 w-full rounded-2xl px-4 text-sm outline-none"
					>
						<option value="disabled">Disabled</option>
						<option value="on_open">When finished</option>
					</select>
				</section>

				<PasswordSection />

				<section className="surface-muted rounded-[1.5rem] p-5 md:col-span-2">
					<div className="flex items-start justify-between gap-4">
						<div>
							<h3 className="text-sm font-medium">Authenticated devices</h3>
							<p className="mt-1 text-xs leading-5 text-muted-foreground">
								Review active browser and app sessions, then revoke any device you no longer use.
							</p>
						</div>
						<MonitorSmartphone className="mt-1 h-4 w-4 text-muted-foreground" aria-hidden="true" />
					</div>

					<div className="mt-4 space-y-3">
						{sessionsLoading && !sessions ? (
							<p className="text-sm text-muted-foreground">Loading devices...</p>
						) : sessionsFailed && !sessions ? (
							<QueryFailure
								title="Could not load devices"
								error={sessionsError}
								onRetry={() => void refetchSessions()}
								isRetrying={sessionsFetching}
								compact
							/>
						) : (
							<>
								{sessionsFailed ? (
									<QueryFailure
										title="Devices could not be refreshed"
										error={sessionsError}
										description="Showing the last available device list."
										onRetry={() => void refetchSessions()}
										isRetrying={sessionsFetching}
										compact
									/>
								) : null}
								{sessionList.length === 0 ? (
									<p className="text-sm text-muted-foreground">No active sessions found.</p>
								) : (
									sessionList.map((session) => (
										<div
											key={session.id}
											className="flex flex-col gap-3 rounded-2xl border border-border/70 bg-background/60 p-4 sm:flex-row sm:items-center sm:justify-between"
										>
											<div className="min-w-0">
												<div className="flex flex-wrap items-center gap-2">
													<p className="truncate text-sm font-medium">{session.deviceName}</p>
													{session.current ? (
														<span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] text-primary">
															This device
														</span>
													) : null}
												</div>
												<p className="mt-1 text-xs text-muted-foreground">
													{session.ipAddress ?? 'Unknown IP'} - Last seen{' '}
													{formatSessionDate(session.lastSeenAt)}
												</p>
											</div>
											<button
												type="button"
												onClick={() => revokeSession.mutate(session.id)}
												disabled={revokeSession.isPending}
												className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-2xl border border-red-500/25 px-3 text-xs font-medium text-red-500 hover:bg-red-500/10 disabled:opacity-50"
											>
												<ShieldX className="h-3.5 w-3.5" aria-hidden="true" />
												Revoke
											</button>
										</div>
									))
								)}
							</>
						)}
					</div>
				</section>
			</div>
		</Dialog>,
		document.body,
	);
}

function PasswordSection() {
	const { changePassword, isOffline } = useAuth();
	const [currentPassword, setCurrentPassword] = useState('');
	const [newPassword, setNewPassword] = useState('');
	const [confirmation, setConfirmation] = useState('');
	const [status, setStatus] = useState<{ kind: 'error' | 'success'; message: string } | null>(null);
	const [isSaving, setIsSaving] = useState(false);
	const passwordsMatch = newPassword === confirmation;
	const canSubmit =
		!isOffline &&
		!isSaving &&
		currentPassword.length > 0 &&
		newPassword.length >= 8 &&
		passwordsMatch;

	async function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (!canSubmit) return;
		setIsSaving(true);
		setStatus(null);
		try {
			await changePassword(currentPassword, newPassword);
			setCurrentPassword('');
			setNewPassword('');
			setConfirmation('');
			setStatus({ kind: 'success', message: 'Password updated. Other sessions were signed out.' });
		} catch (error) {
			setStatus({
				kind: 'error',
				message: error instanceof Error ? error.message : 'Could not update password.',
			});
		} finally {
			setIsSaving(false);
		}
	}

	return (
		<section className="surface-muted rounded-[1.5rem] p-5 md:col-span-2">
			<div className="flex items-start justify-between gap-4">
				<div>
					<h3 className="text-sm font-medium">Change password</h3>
					<p className="mt-1 text-xs leading-5 text-muted-foreground">
						Updating your password signs out every other device.
					</p>
				</div>
				<KeyRound className="mt-1 h-4 w-4 text-muted-foreground" aria-hidden="true" />
			</div>
			<form onSubmit={handleSubmit} className="mt-4 grid gap-3 sm:grid-cols-3">
				<PasswordInput
					label="Current password"
					value={currentPassword}
					onChange={setCurrentPassword}
					autoComplete="current-password"
				/>
				<PasswordInput
					label="New password"
					value={newPassword}
					onChange={setNewPassword}
					autoComplete="new-password"
				/>
				<PasswordInput
					label="Confirm password"
					value={confirmation}
					onChange={setConfirmation}
					autoComplete="new-password"
				/>
				<div className="flex flex-wrap items-center gap-3 sm:col-span-3">
					<button
						type="submit"
						disabled={!canSubmit}
						className="inline-flex h-10 items-center justify-center rounded-xl bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
					>
						{isSaving ? 'Updating...' : 'Update password'}
					</button>
					{!passwordsMatch && confirmation ? (
						<p className="text-xs text-red-500">Passwords do not match.</p>
					) : null}
					{isOffline ? (
						<p className="text-xs text-amber-300">Connect to update your password.</p>
					) : null}
					{status ? (
						<p
							className={cn(
								'text-xs',
								status.kind === 'error' ? 'text-red-500' : 'text-emerald-400',
							)}
							role={status.kind === 'error' ? 'alert' : 'status'}
						>
							{status.message}
						</p>
					) : null}
				</div>
			</form>
		</section>
	);
}

function PasswordInput({
	label,
	value,
	onChange,
	autoComplete,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	autoComplete: 'current-password' | 'new-password';
}) {
	return (
		<label className="grid gap-1.5 text-xs text-muted-foreground">
			{label}
			<input
				type="password"
				value={value}
				onChange={(event) => onChange(event.target.value)}
				autoComplete={autoComplete}
				minLength={autoComplete === 'new-password' ? 8 : undefined}
				className="input-surface h-11 rounded-xl px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary"
			/>
		</label>
	);
}

function formatSessionDate(value: string) {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return 'unknown';
	return new Intl.DateTimeFormat(undefined, {
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
	}).format(date);
}

function ThemeChoice({
	label,
	icon,
	active,
	onClick,
}: {
	label: string;
	icon: React.ReactNode;
	active: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className={
				active
					? 'flex min-h-[4.5rem] min-w-0 overflow-hidden rounded-2xl bg-primary px-1 py-3 font-medium text-primary-foreground'
					: 'flex min-h-[4.5rem] min-w-0 overflow-hidden rounded-2xl border border-border bg-background/70 px-1 py-3 text-muted-foreground hover:bg-accent hover:text-foreground'
			}
		>
			<span className="flex w-full min-w-0 flex-col items-center justify-center gap-2 text-center">
				{icon}
				<span className="block max-w-full text-center text-[10px] leading-tight sm:text-[11px]">
					{label}
				</span>
			</span>
		</button>
	);
}

function ToggleRow({
	label,
	checked,
	onChange,
}: {
	label: string;
	checked: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<label className="flex items-center justify-between gap-3 rounded-2xl border border-border/70 bg-background/60 px-4 py-3 text-sm">
			<span>{label}</span>
			<input
				type="checkbox"
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
				className="h-4 w-4 rounded"
			/>
		</label>
	);
}
