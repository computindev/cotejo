import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  useNavigate,
} from '@tanstack/react-router';
import { z } from 'zod';
import { isUnauthenticatedError, type AppView } from './api';
import { AppShell } from './AppShell';
import { MobileGuidedReviewPage } from './guia/MobileGuidedReviewPage';
import { ReviewPage } from './revisar/ReviewPage';
import { applyTheme, isDark } from './theme';
import './styles.css';

applyTheme(isDark());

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
  audit: z.string().optional(),
  asOf: z.string().optional(),
});

const rootRoute = createRootRoute({
  component: () => <Outlet />,
});

const SETTINGS_PATHS = {
  cuenta: 'cuenta',
  politicas: 'policies',
  asistente: 'agentes',
  claves: 'keys',
} as const satisfies Record<string, AppView>;
type SettingsPath = keyof typeof SETTINGS_PATHS;
const isSettingsPath = (path: string): path is SettingsPath => Object.hasOwn(SETTINGS_PATHS, path);

/** Settings live under /configuracion; /guia is standalone; every other view is a search param of the home route. */
function useChangeView() {
  const navigate = useNavigate();
  return (next: AppView) => {
    if (next === 'guia') {
      void navigate({ to: '/guia' });
      return;
    }
    const seccion = (Object.keys(SETTINGS_PATHS) as SettingsPath[]).find(
      (path) => SETTINGS_PATHS[path] === next,
    );
    void (seccion
      ? navigate({ to: '/configuracion/$seccion', params: { seccion } })
      : navigate({ to: '/', search: { view: next as z.infer<typeof AppSearchSchema>['view'] } }));
  };
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search) => AppSearchSchema.parse(search),
  beforeLoad: ({ search }) => {
    if (search.view === 'policies') {
      throw redirect({ to: '/configuracion/$seccion', params: { seccion: 'politicas' } });
    }
    if (search.view === 'keys') {
      throw redirect({ to: '/configuracion/$seccion', params: { seccion: 'claves' } });
    }
  },
  component: function AppPage() {
    const search = indexRoute.useSearch();
    const changeView = useChangeView();

    return (
      <AppShell
        view={search.view}
        {...(search.audit ? { initialAuditId: search.audit } : {})}
        {...(search.asOf ? { initialAsOf: search.asOf } : {})}
        onChangeView={changeView}
      />
    );
  },
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/configuracion/$seccion',
  beforeLoad: ({ params }) => {
    if (!isSettingsPath(params.seccion)) {
      throw redirect({ to: '/configuracion/$seccion', params: { seccion: 'cuenta' } });
    }
  },
  component: function SettingsPage() {
    const { seccion } = settingsRoute.useParams();
    const changeView = useChangeView();
    return (
      <AppShell
        view={isSettingsPath(seccion) ? SETTINGS_PATHS[seccion] : 'cuenta'}
        onChangeView={changeView}
      />
    );
  },
});

const settingsHomeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/configuracion',
  beforeLoad: () => {
    throw redirect({ to: '/configuracion/$seccion', params: { seccion: 'cuenta' } });
  },
});

/** Address published before settings had their own route. */
const agentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/agentes',
  beforeLoad: () => {
    throw redirect({ to: '/configuracion/$seccion', params: { seccion: 'asistente' } });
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
          void navigate({ to: '/', search: { view: 'pagos' } });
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

const routeTree = rootRoute.addChildren([
  indexRoute,
  settingsRoute,
  settingsHomeRoute,
  agentsRoute,
  guiaRoute,
  reviewRoute,
]);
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
