import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from '@tanstack/react-router';
import { z } from 'zod';
import { ExceptionInbox } from './ExceptionInbox';
import './styles.css';

// Native TanStack Router Zod search-param validation (zero nuqs dependency)
const InboxSearchSchema = z.object({
  view: z
    .enum(['inbox', 'reconciliation', 'duplicates', 'claim-window', 'policies', 'keys'])
    .catch('inbox'),
  filter: z.enum(['exceptions', 'all']).catch('exceptions'),
  draft: z.string().optional(),
  audit: z.string().optional(),
  asOf: z.string().optional(),
});

const rootRoute = createRootRoute({
  component: () => <Outlet />,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search) => InboxSearchSchema.parse(search),
  component: function InboxPage() {
    const search = indexRoute.useSearch();
    const navigate = indexRoute.useNavigate();

    return (
      <ExceptionInbox
        view={search.view}
        filter={search.filter}
        {...(search.draft ? { draftToken: search.draft } : {})}
        {...(search.audit ? { initialAuditId: search.audit } : {})}
        {...(search.asOf ? { initialAsOf: search.asOf } : {})}
        onChangeView={(next) => {
          window.setTimeout(() => {
            void navigate({ search: (prev) => ({ ...prev, view: next }) });
          }, 0);
        }}
        onChangeFilter={(next) => {
          window.setTimeout(() => {
            void navigate({ search: (prev) => ({ ...prev, filter: next }) });
          }, 0);
        }}
      />
    );
  },
});

const routeTree = rootRoute.addChildren([indexRoute]);
const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 20_000,
    },
  },
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </React.StrictMode>,
);
