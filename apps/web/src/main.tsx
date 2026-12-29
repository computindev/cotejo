import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
} from '@tanstack/react-router';
import { z } from 'zod';
import { isUnauthenticatedError } from './api';
import { AppShell } from './AppShell';
import { MobileGuidedReviewPage } from './guia/MobileGuidedReviewPage';
import { ReviewPage } from './revisar/ReviewPage';
import './styles.css';

// Native TanStack Router Zod search-param validation (zero nuqs dependency)
const AppSearchSchema = z.object({
  view: z
    .enum([
      'pagos',
      'cargar',
      'nominas',
      'multicompany',
      'inbox',
      'reconciliation',
      'duplicates',
      'claim-window',
      'policies',
      'keys',
    ])
    .catch('pagos'),
  filter: z.enum(['exceptions', 'all']).catch('exceptions'),
  audit: z.string().optional(),
  asOf: z.string().optional(),
});

const rootRoute = createRootRoute({
  component: () => <Outlet />,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search) => AppSearchSchema.parse(search),
  component: function AppPage() {
    const search = indexRoute.useSearch();
    const navigate = indexRoute.useNavigate();

    return (
      <AppShell
        view={search.view}
        filter={search.filter}
        {...(search.audit ? { initialAuditId: search.audit } : {})}
        {...(search.asOf ? { initialAsOf: search.asOf } : {})}
        onChangeView={(next) => {
          void (next === 'agentes'
            ? navigate({ to: '/agentes' })
            : next === 'guia'
              ? navigate({ to: '/guia' })
              : navigate({ search: (prev) => ({ ...prev, view: next }) }));
        }}
        onChangeFilter={(next) => {
          void navigate({ search: (prev) => ({ ...prev, filter: next }) });
        }}
      />
    );
  },
});

const agentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/agentes',
  component: function AgentsPage() {
    const navigate = agentsRoute.useNavigate();
    return (
      <AppShell
        view="agentes"
        filter="exceptions"
        onChangeView={(next) => {
          if (next === 'guia') {
            void navigate({ to: '/guia' });
          } else if (next !== 'agentes') {
            void navigate({ to: '/', search: { view: next, filter: 'exceptions' } });
          }
        }}
        onChangeFilter={() => undefined}
      />
    );
  },
});

const guiaRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/guia',
  component: function GuiaPage() {
    const navigate = guiaRoute.useNavigate();
    return (
      <MobileGuidedReviewPage
        onBackToApp={() => {
          void navigate({ to: '/', search: { view: 'pagos', filter: 'exceptions' } });
        }}
      />
    );
  },
});

const reviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/review',
  component: ReviewPage,
});

const routeTree = rootRoute.addChildren([indexRoute, agentsRoute, guiaRoute, reviewRoute]);
const router = createRouter({ routeTree });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({
    // An expired session anywhere brings back the sign-in screen.
    onError: (error) => {
      if (isUnauthenticatedError(error)) queryClient.setQueryData(['session'], null);
    },
  }),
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
