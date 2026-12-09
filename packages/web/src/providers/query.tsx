import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';

export function createAppQueryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 1000 * 60,
				gcTime: 7 * 24 * 60 * 60 * 1000,
				// apiFetch owns the bounded GET retry budget. Retrying the
				// query function here would multiply one read into six requests.
				retry: false,
				refetchOnWindowFocus: false,
			},
		},
	});
}

export function QueryProvider({ children, client }: { children: ReactNode; client?: QueryClient }) {
	const [queryClient] = useState(() => client ?? createAppQueryClient());
	return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
