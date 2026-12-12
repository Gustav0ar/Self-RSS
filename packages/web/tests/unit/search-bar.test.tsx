import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SearchBar } from '../../src/components/search/search-bar';

const useSearchMock = vi.fn();
const savePreferences = vi.fn();
let shortcutsEnabled = true;

vi.mock('../../src/hooks/queries', () => ({
	useUpdatePreferences: () => ({ mutate: savePreferences }),
	usePreferences: () => ({ data: { keyboardShortcutsEnabled: shortcutsEnabled } }),
	useSearch: (...args: unknown[]) => useSearchMock(...args),
	usePrefetchArticle: () => vi.fn(),
}));

describe('SearchBar', () => {
	beforeEach(() => {
		shortcutsEnabled = true;
		vi.useFakeTimers();
		useSearchMock.mockReturnValue({
			data: { pages: [{ data: [], cursor: null, hasMore: false }] },
			fetchNextPage: vi.fn(),
			hasNextPage: false,
			error: null,
			isError: false,
			isFetching: false,
			isFetchingNextPage: false,
			isLoading: false,
			refetch: vi.fn(),
		});
	});

	it('saves the trimmed search as a reusable account preference', () => {
		render(<SearchBar onSelectArticle={() => {}} />);
		fireEvent.change(screen.getByRole('combobox'), { target: { value: '  rail  ' } });
		fireEvent.click(screen.getByRole('button', { name: 'Save search' }));
		expect(savePreferences).toHaveBeenCalledWith({
			readingBase: expect.objectContaining({ savedSearches: [] }),
			reading: expect.objectContaining({ savedSearches: ['rail'] }),
		});
	});

	it('honors the disabled shortcuts preference when pressing slash', () => {
		shortcutsEnabled = false;
		render(<SearchBar onSelectArticle={() => {}} />);
		fireEvent.keyDown(document.body, { key: '/' });
		expect(document.activeElement).not.toBe(screen.getByRole('combobox'));
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it('shows a retryable error instead of reporting no results', () => {
		const refetch = vi.fn();
		useSearchMock.mockReturnValue({
			data: undefined,
			error: new TypeError('offline'),
			fetchNextPage: vi.fn(),
			hasNextPage: false,
			isError: true,
			isFetching: false,
			isFetchingNextPage: false,
			isLoading: false,
			refetch,
		});

		render(<SearchBar onSelectArticle={() => {}} />);
		const input = screen.getByPlaceholderText('Search articles...');
		fireEvent.change(input, { target: { value: 'Alpha' } });
		act(() => vi.advanceTimersByTime(300));

		expect(screen.getByRole('alert').textContent).toContain('Search failed');
		expect(screen.queryByText('No results found')).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(refetch).toHaveBeenCalledTimes(1);
	});

	it('keeps stale results visible when a refresh fails', () => {
		useSearchMock.mockReturnValue({
			data: {
				pages: [
					{
						data: [
							{
								id: 'stale-1',
								title: 'Cached story',
								feedTitle: 'Cached feed',
								excerpt: null,
								heroImageUrl: null,
							},
						],
						cursor: null,
						hasMore: false,
					},
				],
			},
			error: new Error('refresh failed'),
			fetchNextPage: vi.fn(),
			hasNextPage: false,
			isError: true,
			isFetching: false,
			isFetchingNextPage: false,
			isLoading: false,
			refetch: vi.fn(),
		});

		render(<SearchBar onSelectArticle={() => {}} />);
		const input = screen.getByPlaceholderText('Search articles...');
		fireEvent.change(input, { target: { value: 'Cached' } });
		act(() => vi.advanceTimersByTime(300));

		expect(screen.getByRole('alert').textContent).toContain('Search could not be refreshed');
		expect(screen.getByRole('option', { name: /Cached story/ })).toBeTruthy();
	});

	it('debounces the search query before passing it to useSearch', () => {
		render(<SearchBar onSelectArticle={() => {}} />);

		const input = screen.getByPlaceholderText('Search articles...');
		fireEvent.change(input, { target: { value: 'Alpha' } });

		expect(useSearchMock).toHaveBeenLastCalledWith('', undefined);

		act(() => {
			vi.advanceTimersByTime(299);
		});
		expect(useSearchMock).toHaveBeenLastCalledWith('', undefined);

		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(useSearchMock).toHaveBeenLastCalledWith('Alpha', undefined);
	});

	it('reports controlled query changes without mutating the displayed route value itself', () => {
		const onQueryChange = vi.fn();
		const { rerender } = render(
			<SearchBar onSelectArticle={() => {}} query="Alpha" onQueryChange={onQueryChange} />,
		);

		const input = screen.getByPlaceholderText('Search articles...') as HTMLInputElement;
		expect(input.value).toBe('Alpha');

		fireEvent.change(input, { target: { value: 'Beta' } });

		expect(onQueryChange).toHaveBeenCalledWith('Beta');
		expect(input.value).toBe('Alpha');

		rerender(<SearchBar onSelectArticle={() => {}} query="Beta" onQueryChange={onQueryChange} />);
		expect(input.value).toBe('Beta');
	});

	it('selects the highlighted result when the user presses Enter', () => {
		const onSelect = vi.fn();
		useSearchMock.mockReturnValue({
			data: {
				pages: [
					{
						data: [
							{
								id: 'a-1',
								title: 'Alpha',
								feedTitle: 'Feed A',
								excerpt: null,
								heroImageUrl: null,
							},
							{
								id: 'a-2',
								title: 'Beta',
								feedTitle: 'Feed A',
								excerpt: null,
								heroImageUrl: null,
							},
						],
						cursor: null,
						hasMore: false,
					},
				],
			},
			fetchNextPage: vi.fn(),
			hasNextPage: false,
			isFetchingNextPage: false,
			isLoading: false,
		});

		render(<SearchBar onSelectArticle={onSelect} />);
		const input = screen.getByPlaceholderText('Search articles...');
		fireEvent.change(input, { target: { value: 'Al' } });

		act(() => {
			vi.advanceTimersByTime(300);
		});

		fireEvent.keyDown(input, { key: 'ArrowDown' });
		fireEvent.keyDown(input, { key: 'Enter' });

		expect(onSelect).toHaveBeenCalledWith('a-1');
	});

	it('cannot select a previous search result while a new query is settling', () => {
		useSearchMock.mockReturnValue({
			data: { pages: [{ data: [{ id: 'previous', title: 'Alpha', feedTitle: 'Feed' }] }] },
		});
		const onSelect = vi.fn();
		render(<SearchBar onSelectArticle={onSelect} />);
		const input = screen.getByRole('combobox');
		fireEvent.change(input, { target: { value: 'Alpha' } });
		act(() => vi.advanceTimersByTime(300));
		fireEvent.keyDown(input, { key: 'ArrowDown' });
		fireEvent.change(input, { target: { value: 'Beta' } });
		fireEvent.keyDown(input, { key: 'Enter' });
		expect(onSelect).not.toHaveBeenCalled();
		expect(screen.queryByRole('option')).toBeNull();
		expect(input.hasAttribute('aria-activedescendant')).toBe(false);
	});

	it('returns focus to the input when search is cleared', () => {
		render(<SearchBar onSelectArticle={() => {}} />);
		const input = screen.getByRole('combobox');
		fireEvent.change(input, { target: { value: 'Alpha' } });
		const clear = screen.getByRole('button', { name: 'Clear search' });
		clear.focus();
		fireEvent.click(clear);
		expect(document.activeElement).toBe(input);
	});
	it('passes the active category id when current scope is selected', () => {
		render(<SearchBar onSelectArticle={() => {}} categoryId="category-1" />);
		const input = screen.getByPlaceholderText('Search articles...');
		fireEvent.change(input, { target: { value: 'Alpha' } });
		act(() => {
			vi.advanceTimersByTime(300);
		});

		fireEvent.click(screen.getByRole('button', { name: 'Current' }));

		expect(useSearchMock).toHaveBeenLastCalledWith('Alpha', 'category-1');
	});

	it('clears the highlighted result when switching search scope', () => {
		useSearchMock.mockImplementation((_query: string, categoryId?: string) => ({
			data: {
				pages: [
					{
						data: categoryId
							? [
									{
										id: 'category-a',
										title: 'Current Alpha',
										feedTitle: 'Scoped Feed',
										excerpt: null,
										heroImageUrl: null,
									},
									{
										id: 'category-b',
										title: 'Current Beta',
										feedTitle: 'Scoped Feed',
										excerpt: null,
										heroImageUrl: null,
									},
								]
							: [
									{
										id: 'all-a',
										title: 'All Alpha',
										feedTitle: 'All Feed',
										excerpt: null,
										heroImageUrl: null,
									},
									{
										id: 'all-b',
										title: 'All Beta',
										feedTitle: 'All Feed',
										excerpt: null,
										heroImageUrl: null,
									},
								],
						cursor: null,
						hasMore: false,
					},
				],
			},
			fetchNextPage: vi.fn(),
			hasNextPage: false,
			isFetchingNextPage: false,
			isLoading: false,
		}));

		render(<SearchBar onSelectArticle={() => {}} categoryId="category-1" />);
		const input = screen.getByRole('combobox', { name: 'Search articles' });
		fireEvent.change(input, { target: { value: 'Al' } });
		act(() => {
			vi.advanceTimersByTime(300);
		});

		fireEvent.keyDown(input, { key: 'ArrowDown' });
		fireEvent.keyDown(input, { key: 'ArrowDown' });
		expect(screen.getByRole('option', { name: /All Beta/ }).getAttribute('aria-selected')).toBe(
			'true',
		);

		fireEvent.click(screen.getByRole('button', { name: 'Current' }));

		expect(
			screen.getByRole('option', { name: /Current Alpha/ }).getAttribute('aria-selected'),
		).toBe('false');
		expect(screen.getByRole('option', { name: /Current Beta/ }).getAttribute('aria-selected')).toBe(
			'false',
		);
		expect(input.getAttribute('aria-activedescendant')).toBeNull();
	});

	it('wires combobox controls, active descendant, options, and scope pressed state', () => {
		useSearchMock.mockReturnValue({
			data: {
				pages: [
					{
						data: [
							{
								id: 'a-1',
								title: 'Alpha',
								feedTitle: 'Feed A',
								excerpt: null,
								heroImageUrl: null,
							},
						],
						cursor: 'page-2',
						hasMore: true,
					},
					{
						data: [{ id: 'a-1', title: 'Alpha', feedTitle: 'Feed A' }],
						cursor: null,
						hasMore: false,
					},
				],
			},
			fetchNextPage: vi.fn(),
			hasNextPage: false,
			isFetchingNextPage: false,
			isLoading: false,
		});

		render(<SearchBar onSelectArticle={() => {}} categoryId="category-1" />);
		const input = screen.getByRole('combobox', { name: 'Search articles' });
		fireEvent.change(input, { target: { value: 'Al' } });
		act(() => {
			vi.advanceTimersByTime(300);
		});

		const listbox = screen.getByRole('listbox', { name: 'Search results' });
		const option = screen.getByRole('option', { name: /Alpha/ });
		expect(input.getAttribute('aria-controls')).toBe(listbox.id);
		expect(option.getAttribute('aria-selected')).toBe('false');

		fireEvent.keyDown(input, { key: 'ArrowDown' });
		expect(input.getAttribute('aria-activedescendant')).toBe(option.id);
		expect(option.getAttribute('aria-selected')).toBe('true');
		expect(screen.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('true');
		expect(screen.getByRole('button', { name: 'Current' }).getAttribute('aria-pressed')).toBe(
			'false',
		);
	});

	it('caps rendered result rows and lazy-loads thumbnails', () => {
		const fetchNextPage = vi.fn();
		useSearchMock.mockReturnValue({
			data: {
				pages: [
					{
						data: Array.from({ length: 90 }, (_, index) => ({
							id: `a-${index}`,
							title: `Article ${index}`,
							feedTitle: 'Feed A',
							excerpt: null,
							heroImageUrl: `https://example.com/${index}.jpg`,
						})),
						cursor: 'next',
						hasMore: true,
					},
				],
			},
			fetchNextPage,
			hasNextPage: true,
			isFetchingNextPage: false,
			isLoading: false,
		});

		render(<SearchBar onSelectArticle={() => {}} />);
		const input = screen.getByPlaceholderText('Search articles...');
		fireEvent.change(input, { target: { value: 'Al' } });
		act(() => {
			vi.advanceTimersByTime(300);
		});

		expect(screen.getAllByRole('option')).toHaveLength(80);
		expect(screen.queryByRole('button', { name: 'Load more results' })).toBeNull();
		expect(screen.getByText(/Showing the first 80 results/)).toBeTruthy();
		expect(fetchNextPage).not.toHaveBeenCalled();
		const image = document.querySelector<HTMLImageElement>('img[src="https://example.com/0.jpg"]');
		expect(image?.getAttribute('loading')).toBe('lazy');
		expect(image?.getAttribute('decoding')).toBe('async');
		expect(image?.getAttribute('referrerpolicy')).toBe('no-referrer');
	});
});
