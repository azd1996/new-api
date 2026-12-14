/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { getCoreRowModel, useReactTable } from '@tanstack/react-table'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import z from 'zod'

import { api } from '@/lib/api'
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

import { tokenRangeSearchFields } from '../../lib/token-range'
import { CommonLogsFilterBar } from '../common-logs-filter-bar'
import { UsageLogsProvider } from '../usage-logs-provider'

function FilterFixture() {
  const table = useReactTable({
    data: [],
    columns: [],
    getCoreRowModel: getCoreRowModel(),
  })
  return (
    <UsageLogsProvider>
      <CommonLogsFilterBar table={table} />
    </UsageLogsProvider>
  )
}

const LIST_ENDPOINTS = new Set([
  '/api/channel/models_enabled',
  '/api/log/nodes',
  '/api/group/',
])

async function renderAdminFilter(initialUrl = '/usage-logs/common') {
  useAuthStore
    .getState()
    .auth.setUser({ id: 1, username: 'admin', role: ROLE.ADMIN })
  vi.spyOn(api, 'get').mockImplementation(async (url) => ({
    data: {
      success: true,
      data: LIST_ENDPOINTS.has(String(url)) ? [] : { quota: 0, rpm: 0, tpm: 0 },
    },
  }))
  const root = createRootRoute()
  const auth = createRoute({ getParentRoute: () => root, id: '_authenticated' })
  const logs = createRoute({
    getParentRoute: () => auth,
    path: '/usage-logs/$section',
    component: FilterFixture,
    validateSearch: z.object(tokenRangeSearchFields).passthrough(),
  })
  const router = createRouter({
    routeTree: root.addChildren([auth.addChildren([logs])]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  await userEvent.click(await screen.findByRole('button', { name: /Expand/ }))
  return router
}

// rowOf returns the advanced-filter row holding the field labelled `label`
// (input placeholder, visible text or accessible name).
function rowOf(label: string) {
  const field =
    screen.queryByPlaceholderText(label) ??
    screen.queryByRole('combobox', { name: label }) ??
    screen.getByText(label)
  const row = field.closest('[data-slot="logs-filter-row"]')
  expect(row, label).not.toBeNull()
  if (!row) throw new Error(`Filter row not found: ${label}`)
  return row
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useAuthStore.setState(useAuthStore.getInitialState(), true)
})

it('applies both token ranges only on Search, preserves zero and clears the ranges on Reset', async () => {
  const router = await renderAdminFilter()
  const user = userEvent.setup()
  const min = screen.getByLabelText('Input Tokens Min')
  await screen.findByText('Usage')
  vi.mocked(api.get).mockClear()
  await user.type(min, '0')
  await user.type(screen.getByLabelText('Input Tokens Max'), '100')
  await user.type(screen.getByLabelText('Output Tokens Min'), '5')
  await user.type(screen.getByLabelText('Output Tokens Max'), '10')
  expect(router.state.location.search).not.toHaveProperty('promptTokensMin')
  expect(api.get).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: /Collapse/ })).toHaveTextContent(
    '2'
  )
  const requests = vi
    .mocked(api.get)
    .mock.calls.filter(([url]) => String(url).includes('/stat?'))
  await user.click(screen.getByRole('button', { name: 'Search' }))
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({
      page: 1,
      promptTokensMin: '0',
      promptTokensMax: '100',
      completionTokensMin: '5',
      completionTokensMax: '10',
    })
  )
  expect(min).toHaveValue('0')
  await waitFor(() =>
    expect(
      vi
        .mocked(api.get)
        .mock.calls.filter(([url]) => String(url).includes('/stat?')).length
    ).toBeGreaterThan(requests.length)
  )
  const call = [...vi.mocked(api.get).mock.calls]
    .reverse()
    .find(([url]) => String(url).includes('/stat?'))
  expect(call).toBeDefined()
  expect(
    new URL(String(call?.[0]), 'http://localhost').searchParams.get(
      'prompt_tokens_min'
    )
  ).toBe('0')
  await user.click(screen.getByRole('button', { name: 'Reset' }))
  await waitFor(() =>
    expect(router.state.location.search).not.toHaveProperty('promptTokensMin')
  )
  for (const label of [
    'Input Tokens Min',
    'Input Tokens Max',
    'Output Tokens Min',
    'Output Tokens Max',
  ]) {
    expect(screen.getByLabelText(label)).toHaveValue('')
  }
  expect(screen.getByRole('button', { name: 'Reset' })).toBeDisabled()
})

it.each(['-1', '1.5', '9007199254740992', 'abc'])(
  'blocks invalid token bound %s with an associated inline error and no query',
  async (value) => {
    const router = await renderAdminFilter()
    const min = screen.getByLabelText('Input Tokens Min')
    fireEvent.change(min, { target: { value } })
    const before = router.state.location.search
    await userEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(router.state.location.search).toEqual(before)
    expect(min).toHaveAttribute('aria-invalid', 'true')
    const errorId = min.getAttribute('aria-describedby')
    expect(errorId).toBeTruthy()
    expect(min).toHaveAccessibleDescription(
      'Token bounds must be decimal integers from 0 to 9007199254740991.'
    )
  }
)

it('blocks a reversed token range on Enter, then accepts equal bounds', async () => {
  const router = await renderAdminFilter()
  const user = userEvent.setup()
  await user.type(screen.getByLabelText('Output Tokens Min'), '2')
  await user.type(screen.getByLabelText('Output Tokens Max'), '1{Enter}')
  expect(router.state.location.search).not.toHaveProperty('completionTokensMin')
  expect(screen.getByLabelText('Output Tokens Max')).toHaveAttribute(
    'aria-invalid',
    'true'
  )
  expect(
    screen.getByText('Minimum tokens must not exceed maximum tokens.')
  ).toBeVisible()
  await user.clear(screen.getByLabelText('Output Tokens Max'))
  await user.type(screen.getByLabelText('Output Tokens Max'), '2{Enter}')
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({
      completionTokensMin: '2',
      completionTokensMax: '2',
    })
  )
})

it('hydrates a zero URL bound without dropping it and exposes malformed URL bounds inline', async () => {
  await renderAdminFilter(
    '/usage-logs/common?promptTokensMin=0&completionTokensMax=1.5'
  )
  expect(screen.getByLabelText('Input Tokens Min')).toHaveValue('0')
  expect(screen.getByLabelText('Output Tokens Max')).toHaveValue('1.5')
  expect(screen.getByLabelText('Output Tokens Max')).toHaveAttribute(
    'aria-invalid',
    'true'
  )
  expect(screen.getByText('Invalid token range filter')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: /Collapse/ }))
  expect(screen.getByText('Invalid token range filter')).toBeVisible()
  expect(screen.getByRole('button', { name: /Expand/ })).toHaveTextContent('2')
  expect(
    vi
      .mocked(api.get)
      .mock.calls.filter(([url]) => String(url).includes('/stat?'))
  ).toEqual([])
})

it('groups the customer and downstream filters into the last advanced row', async () => {
  await renderAdminFilter()

  const rows = [...document.querySelectorAll('[data-slot="logs-filter-row"]')]
  const customerRow = rowOf('Customer Name')
  for (const label of [
    'Customer ID',
    'Downstream Request ID',
    'Downstream Trace Tag',
  ]) {
    expect(rowOf(label)).toBe(customerRow)
  }
  expect(rows.at(-1)).toBe(customerRow)
})

it('puts node, retry, status code and error keyword on their own row', async () => {
  await renderAdminFilter()

  const nodeRow = rowOf('Node Name')
  for (const label of ['Retry triggered', 'Status Code', 'Error Keyword']) {
    expect(rowOf(label)).toBe(nodeRow)
  }
  expect(nodeRow).not.toBe(rowOf('Session ID'))
  expect(nodeRow).not.toBe(rowOf('Customer Name'))
})

it('puts the retry rule keyword filter beside error keyword with an exclude toggle', async () => {
  await renderAdminFilter()

  expect(rowOf('Retry Rule')).toBe(rowOf('Error Keyword'))

  const toggle = screen.getByRole('button', { name: 'Retry Rule: Equals' })
  await userEvent.click(toggle)
  expect(
    screen.getByRole('button', { name: 'Retry Rule: Exclude' })
  ).toHaveAttribute('aria-pressed', 'true')
})

it('keeps Session ID Source beside Session ID in the first advanced row', async () => {
  await renderAdminFilter()

  const sessionIdRow = rowOf('Session ID')
  expect(rowOf('Session ID Source')).toBe(sessionIdRow)

  const fields = [...sessionIdRow.children]
  const sessionIdIndex = fields.findIndex((field) =>
    field.contains(screen.getByPlaceholderText('Session ID'))
  )
  const sourceIndex = fields.findIndex((field) =>
    field.contains(screen.getByRole('combobox', { name: 'Session ID Source' }))
  )
  expect(sourceIndex).toBe(sessionIdIndex + 1)
})

it('offers the request adjustment tokens with an exclude toggle in the first row', async () => {
  await renderAdminFilter()

  const adjustmentsRow = rowOf('Request Adjustments')
  expect(adjustmentsRow).toBe(rowOf('Session ID'))

  const toggle = screen.getByRole('button', { name: 'Request Adjustments: Equals' })
  await userEvent.click(toggle)
  expect(
    screen.getByRole('button', { name: 'Request Adjustments: Exclude' })
  ).toHaveAttribute('aria-pressed', 'true')

  const combobox = screen.getByRole('combobox', { name: 'Request Adjustments' })
  await userEvent.click(combobox)
  for (const label of [
    'Normalize content shape',
    'Fallback cache breakpoint',
    'Fix volatile breakpoint',
    'Stable base breakpoint',
    'Retain previous breakpoint',
    'Force extended TTL',
  ]) {
    expect(
      await screen.findByRole('option', { name: label })
    ).toBeInTheDocument()
  }
})

it('keeps common log filter columns adaptive instead of splitting them into twelve narrow tracks', async () => {
  await renderAdminFilter()

  const primaryFilters = screen.getByRole('button', {
    name: 'Model Name: Equals',
  }).parentElement?.parentElement?.parentElement
  expect(primaryFilters?.className).toContain(
    'sm:grid-cols-[repeat(auto-fit,minmax(10rem,1fr))]'
  )
  expect(primaryFilters?.className).not.toContain('lg:grid-cols-12')

  const advancedRows = [
    ...document.querySelectorAll('[data-slot="logs-filter-row"]'),
  ]
  expect(advancedRows.length).toBeGreaterThan(0)
  expect(advancedRows[0].className).toContain(
    'sm:grid-cols-[repeat(auto-fill,minmax(10rem,1fr))]'
  )
  expect(advancedRows[0].className).not.toContain('lg:grid-cols-12')
})

it('gives group, node name and customer ID filters two adaptive grid tracks', async () => {
  await renderAdminFilter()

  let groupField: HTMLElement | null = screen.getByRole('combobox', {
    name: 'Group',
  })
  while (groupField && !groupField.classList.contains('sm:col-span-2')) {
    groupField = groupField.parentElement
  }
  expect(groupField).not.toBeNull()

  const nodeRow = rowOf('Node Name')
  expect(nodeRow.children[0].classList.contains('sm:col-span-2')).toBe(true)

  const customerRow = rowOf('Customer ID')
  expect(customerRow.children[1].classList.contains('sm:col-span-2')).toBe(true)
})
