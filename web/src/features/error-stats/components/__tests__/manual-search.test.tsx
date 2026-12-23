import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { ErrorStats } from '../../index'

afterEach(() => {
  cleanup()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  vi.restoreAllMocks()
})

it('requests detailed errors only after submitting the filters', async () => {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'tester', role: 10 })
  const get = vi.spyOn(api, 'get').mockResolvedValue({
    data: { success: true, data: [] },
  })
  const root = createRootRoute()
  const auth = createRoute({ getParentRoute: () => root, id: '_authenticated' })
  const page = createRoute({
    getParentRoute: () => auth,
    path: '/error-stats/',
    component: ErrorStats,
    validateSearch: (search: Record<string, unknown>) => search,
  })
  const router = createRouter({
    routeTree: root.addChildren([auth.addChildren([page])]),
    history: createMemoryHistory({ initialEntries: ['/error-stats'] }),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  const user = userEvent.setup()
  const search = await screen.findByRole('button', { name: 'Search' })
  const statsRequests = () =>
    get.mock.calls
      .map(([url]) => url)
      .filter((url) => url.startsWith('/api/log/error-stats?'))

  expect(statsRequests()).toHaveLength(0)
  await user.type(screen.getByRole('textbox', { name: 'Status Code' }), '429')
  expect(statsRequests()).toHaveLength(0)
  await user.click(search)
  await waitFor(() => expect(statsRequests()).toHaveLength(1))
  expect(statsRequests()[0]).toContain('status_code=429')
})
