import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TopBar } from '../../src/components/layout/top-bar';

const setThemeMock = vi.fn();
const mutateMock = vi.fn();
const logoutMock = vi.fn();
let logoutErrorMock: string | null = null;
let isLoggingOutMock = false;

vi.mock('../../src/routes/history-router', () => ({
	Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
		<a href={to} {...rest}>
			{children}
		</a>
	),
}));

vi.mock('../../src/components/preferences/preferences-panel', () => ({
	PreferencesPanel: () => <div data-testid="preferences-panel" />,
}));

vi.mock('../../src/components/search/search-bar', () => ({
	SearchBar: () => <div data-testid="search-bar" />,
}));

vi.mock('../../src/providers/auth', () => ({
	useAuth: () => ({
		isAuthenticated: true,
		isLoggingOut: isLoggingOutMock,
		logout: logoutMock,
		logoutError: logoutErrorMock,
		username: 'admin@example.com',
	}),
}));

vi.mock('../../src/providers/theme', () => ({
	useTheme: () => ({
		theme: 'dark',
		resolvedTheme: 'dark',
		setTheme: setThemeMock,
	}),
}));

vi.mock('../../src/hooks/queries', () => ({
	useUpdatePreferences: () => ({
		mutate: mutateMock,
	}),
}));

describe('TopBar', () => {
	beforeEach(() => {
		logoutErrorMock = null;
		isLoggingOutMock = false;
		logoutMock.mockClear();
	});

	it('disables repeated sign-out attempts while revocation is in flight', () => {
		isLoggingOutMock = true;
		render(<TopBar />);

		expect((screen.getByRole('button', { name: 'Sign out' }) as HTMLButtonElement).disabled).toBe(
			true,
		);
	});

	it('shows a truthful logout failure and keeps retry available', () => {
		logoutErrorMock = 'Sign out failed. Your session is still active; please try again.';
		render(<TopBar />);

		expect(screen.getByRole('alert').textContent).toContain('session is still active');
		fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
		expect(logoutMock).toHaveBeenCalledTimes(1);
	});

	it('cycles from dark to system and persists the preference', () => {
		render(<TopBar />);

		fireEvent.click(screen.getByRole('button', { name: 'Toggle theme' }));

		expect(setThemeMock).toHaveBeenCalledWith('system');
		expect(mutateMock).toHaveBeenCalledWith({ theme: 'system' });
	});

	it('keeps stats navigation available at mobile sizes', () => {
		render(<TopBar />);

		const statsLink = screen.getByRole('link', { name: 'Stats' });
		expect(statsLink.className).toContain('inline-flex');
		expect(statsLink.className).not.toContain('hidden');
	});
});
