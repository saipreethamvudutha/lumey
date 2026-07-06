import { QueryClient } from '@tanstack/react-query';

/**
 * The app's single QueryClient, in its own module so non-React code (the auth
 * store, the axios 401 interceptor) can reach it. Exposed primarily so LOGOUT
 * can wipe the cache: without `queryClient.clear()` on sign-out, a shared
 * browser would serve the previous user's cached org/task/receipt data to the
 * next user until each query refetched (a cross-user data leak).
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30 * 1000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});
