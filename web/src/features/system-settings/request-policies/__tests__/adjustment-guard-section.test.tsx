/*
Copyright (C) 2026 QuantumNous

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
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import { SettingsPageProvider } from '../../components/settings-page-context'
import { AdjustmentGuardSection } from '../adjustment-guard-section'
import {
  defaultRequestPolicySettings,
  type RequestPolicySettings,
} from '../defaults'

let client: QueryClient
let currentOptions: Record<string, string>

beforeEach(() => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  currentOptions = {
    'adjustment_guard_setting.enabled': 'true',
    'adjustment_guard_setting.grace_seconds': '86400',
  }
  vi.spyOn(api, 'patch').mockImplementation(async (_url, request) => {
    currentOptions = {
      ...currentOptions,
      ...(request as { options: Record<string, string> }).options,
    }
    return { data: { success: true, data: { options: currentOptions } } }
  })
})

afterEach(async () => {
  cleanup()
  client.clear()
  vi.restoreAllMocks()
  await i18next.changeLanguage('en')
})

function Workspace({
  defaultValues,
}: {
  defaultValues: RequestPolicySettings
}) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  return (
    <>
      <div ref={setContainer} />
      <SettingsPageProvider actionsContainer={container}>
        <AdjustmentGuardSection defaultValues={defaultValues} />
      </SettingsPageProvider>
    </>
  )
}

it('renders the defaults and saves only the changed adjustment guard options', async () => {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const view = render(
    <QueryClientProvider client={client}>
      <RouterContextProvider router={router}>
        <Workspace defaultValues={defaultRequestPolicySettings} />
      </RouterContextProvider>
    </QueryClientProvider>
  )

  const enabledSwitch = await screen.findByRole('switch', {
    name: 'Enable adjustment guard',
  })
  expect(enabledSwitch).toBeChecked()
  const graceInput = screen.getByRole('spinbutton', {
    name: 'Grace period (seconds)',
  })
  expect(graceInput).toHaveValue(86400)

  await userEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
  await waitFor(() => expect(api.patch).not.toHaveBeenCalled())

  fireEvent.change(graceInput, { target: { value: '3600' } })
  await userEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
  await waitFor(() =>
    expect(api.patch).toHaveBeenCalledExactlyOnceWith(
      '/api/option/request_policy',
      { options: { 'adjustment_guard_setting.grace_seconds': '3600' } }
    )
  )

  // The parent settings page refreshes its values after a successful save.
  view.rerender(
    <QueryClientProvider client={client}>
      <RouterContextProvider router={router}>
        <Workspace
          defaultValues={{
            ...defaultRequestPolicySettings,
            'adjustment_guard_setting.grace_seconds': 3600,
          }}
        />
      </RouterContextProvider>
    </QueryClientProvider>
  )

  await userEvent.click(enabledSwitch)
  expect(enabledSwitch).not.toBeChecked()
  expect(graceInput).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
  await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2))
  expect(api.patch).toHaveBeenLastCalledWith('/api/option/request_policy', {
    options: { 'adjustment_guard_setting.enabled': 'false' },
  })
})
