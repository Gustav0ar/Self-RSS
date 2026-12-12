import {
	type ArticleListItem,
	defaultReadingSettings,
	type ReadingSettings,
} from '@self-feed/shared';
import { dehydrate, QueryClient } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useBackgroundDownloads } from '../../src/hooks/use-reading-policy';
import { boundedState, freshQueries } from '../../src/lib/offline-query-cache';
import { filterStories, groupStories } from '../../src/lib/reading';

function article(id: string, feedId: string): ArticleListItem {
	return {
		id,
		feedId,
		feedTitle: 'Feed',
		feedFaviconUrl: null,
		canonicalUrl: null,
		title: 'Article',
		author: null,
		excerpt: null,
		heroImageUrl: null,
		publishedAt: null,
		displayedAt: '2026-09-01T00:00:00.000Z',
		isRead: false,
		isSaved: false,
		contentStatus: 'feed_ready',
		contentVersion: 1,
	};
}

it('groups syndicated links, preserves same-feed entries and excludes muted stories from expansion', () => {
	const first = {
		...article('a', 'one'),
		canonicalUrl: 'https://example.org/story?utm_source=a#post',
	};
	const other = { ...article('b', 'two'), canonicalUrl: 'https://example.org/story' };
	expect(
		groupStories([first, { ...other, title: 'A different report' }], new Set()).articles,
	).toHaveLength(2);
	const items = filterStories(
		[
			first,
			other,
			{ ...first, id: 'c', author: 'Muted' },
			{ ...other, id: 'd', excerpt: 'A sponsored report' },
		],
		{ ...defaultReadingSettings, mutedAuthors: ['muted'], mutedKeywords: ['SPONSORED'] },
	);
	expect(groupStories(items, new Set())).toEqual({
		articles: [first],
		sources: new Map([['a', 2]]),
		copies: new Map(),
	});
	expect(groupStories(items, new Set(), true, true).copies.get('a')).toEqual(['b']);
	expect(groupStories(items, new Set(['a']), true, true).copies.size).toBe(0);
	expect(groupStories(items, new Set(['a'])).articles).toEqual([first, other]);
	expect(groupStories(items, new Set(), false).articles).toEqual([first, other]);
	expect(groupStories([first, { ...first, id: 'repeat' }], new Set()).articles).toHaveLength(2);
});

it('keeps only saved text past the offline cache age limit and releases it once unsaved', () => {
	const qc = new QueryClient();
	const old = { updatedAt: Date.now() - 9 * 86400000 };
	const data = { isSaved: true, contentHtml: '<p>Saved text</p>' };
	qc.setQueryData(['article', 'saved'], data, old);
	qc.setQueryData(['article', 'regular'], { ...data, isSaved: false }, old);
	expect(boundedState(dehydrate(qc)).queries.map((q) => q.queryKey)).toEqual([
		['article', 'saved'],
	]);
	expect(freshQueries(dehydrate(qc))).toHaveLength(1);
	qc.setQueryData(['article', 'saved'], { ...data, isSaved: false }, old);
	expect(boundedState(dehydrate(qc)).queries).toHaveLength(0);
	qc.clear();
});

it('expires timed author and keyword mutes independently and keeps permanent ones', () => {
	const rows = [
		{ ...article('1', 'a'), author: 'Ada' },
		{ ...article('2', 'b'), title: 'Noise' },
		{ ...article('3', 'c'), title: 'Draft' },
	];
	const policy = {
		...defaultReadingSettings,
		mutedAuthors: ['Ada'],
		mutedKeywords: ['Noise', 'Draft'],
		muteUntil: { 'author:Ada': 100, 'keyword:Noise': 110 },
	};
	expect(filterStories(rows, policy, 99)).toEqual([]);
	expect(filterStories(rows, policy, 100)).toEqual([rows[0]]);
	expect(filterStories(rows, policy, 110)).toEqual(rows.slice(0, 2));
});

it('protects saved text and evicts the oldest temporary article first when the budget shrinks', () => {
	const qc = new QueryClient();
	const now = Date.now();
	for (const [index, id] of ['saved', 'old', 'recent'].entries()) {
		qc.setQueryData(
			['article', id],
			{ id, isSaved: id === 'saved', contentText: 'x'.repeat(1000) },
			{ updatedAt: now + index },
		);
	}
	const all = dehydrate(qc);
	expect(boundedState(all, 3000).queries.map((q) => q.queryKey[1])).toEqual(['saved', 'recent']);
	expect(boundedState(all, 1).queries.map((q) => q.queryKey[1])).toEqual(['saved']);
	qc.clear();
});

it('pauses Wi-Fi-only downloads on unknown and cellular connections and responds to network changes', () => {
	const connection = Object.assign(new EventTarget(), { type: 'unknown' });
	vi.stubGlobal('navigator', { connection });
	try {
		const { result, rerender, unmount } = renderHook<boolean, ReadingSettings['downloadPolicy']>(
			useBackgroundDownloads,
			{ initialProps: 'wifi' },
		);
		expect(result.current).toBe(false);
		function switchNetwork(type: string) {
			connection.type = type;
			act(() => {
				connection.dispatchEvent(new Event('change'));
			});
		}
		switchNetwork('wifi');
		expect(result.current).toBe(true);
		rerender('manual');
		expect(result.current).toBe(false);
		rerender('wifi');
		switchNetwork('cellular');
		expect(result.current).toBe(false);
		rerender('any');
		expect(result.current).toBe(true);
		unmount();
	} finally {
		vi.unstubAllGlobals();
	}
});
