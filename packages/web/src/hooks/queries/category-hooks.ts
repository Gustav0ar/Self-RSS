import type {
	ApiResponse,
	CategoryTreeResponse,
	CategoryWithCounts,
	ReorderCategoriesResponse,
} from '@self-feed/shared';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';

// --- Categories ---

export const categoriesQuery = queryOptions({
	queryKey: ['categories'],
	// The sidebar renders feeds from the category tree, including their
	// latest sync health. Poll this source directly so recovered feeds stop
	// showing stale warnings without disturbing the article list.
	refetchInterval: 60_000,
	refetchIntervalInBackground: false,
	queryFn: ({ signal }) =>
		apiFetch<ApiResponse<CategoryTreeResponse>>('/categories', { signal }).then((r) =>
			Array.isArray(r.data) ? r.data : r.data.categories,
		),
});

export function useCategories() {
	return useQuery(categoriesQuery);
}

export function useCreateCategory() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (data: { name: string; parentCategoryId?: string | null }) =>
			apiFetch<ApiResponse<CategoryWithCounts>>('/categories', {
				method: 'POST',
				body: JSON.stringify(data),
			}),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ['categories'] });
			qc.invalidateQueries({ queryKey: ['stats'] });
		},
	});
}

export function useUpdateCategory() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({
			id,
			...data
		}: {
			id: string;
			name?: string;
			parentCategoryId?: string | null;
			sortOrder?: number;
		}) =>
			apiFetch<ApiResponse<CategoryWithCounts>>(`/categories/${id}`, {
				method: 'PATCH',
				body: JSON.stringify(data),
			}),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ['categories'] });
			qc.invalidateQueries({ queryKey: ['stats'] });
		},
	});
}

export function useReorderCategories() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (data: { updates: { id: string; sortOrder: number }[] }) =>
			apiFetch<ApiResponse<ReorderCategoriesResponse>>('/categories/reorder', {
				method: 'PATCH',
				body: JSON.stringify(data),
			}),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ['categories'] });
			qc.invalidateQueries({ queryKey: ['stats'] });
		},
	});
}

export function useDeleteCategory() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: (id: string) => apiFetch(`/categories/${id}`, { method: 'DELETE' }),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ['categories'] });
			qc.invalidateQueries({ queryKey: ['feeds'] });
			qc.invalidateQueries({ queryKey: ['articles'] });
			qc.invalidateQueries({ queryKey: ['stats'] });
		},
	});
}
