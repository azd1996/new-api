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
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { toast } from 'sonner'
import { beforeEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import { SettingsPageProvider } from '../../components/settings-page-context'
import { SystemBehaviorSection } from '../system-behavior-section'

function Fixture(props: { abortAll?: boolean; customerIds?: string[] }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  return (
    <>
      <div ref={setContainer} />
      <SettingsPageProvider actionsContainer={container}>
        <SystemBehaviorSection
          defaultValues={{
            DefaultCollapseSidebar: false,
            DemoSiteEnabled: false,
            SelfUseModeEnabled: false,
            AllowUnsetModelRatio: false,
            DebugEnabled: false,
            'extended_cache_ttl_setting.rules': [],
            'metadata_injection_disable_setting.rules': [],
            'cache_breakpoint_fix_setting.rules': [],
            'stable_base_breakpoint_setting.rules': [],
            'fallback_cache_breakpoint_setting.rules': [],
            'retain_previous_breakpoint_setting.rules': [],
            'normalize_content_shape_setting.rules': [],
            'prompt_cache_key_injection_setting.rules': [],
            'claude_volatile_tail_pattern_setting.patterns': [],
            'client_disconnect_setting.abort_all': props.abortAll,
            'client_disconnect_setting.customer_ids': props.customerIds,
            'client_disconnect_setting.rules': [
              { token_name: 'team-a', model: 'gpt-4o' },
            ],
            'debug_scope_setting.rules': [],
          }}
        />
      </SettingsPageProvider>
    </>
  )
}

async function renderSettings(abortAll?: boolean, customerIds?: string[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <Fixture abortAll={abortAll} customerIds={customerIds} />
      ),
    }),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  return screen.findByRole('switch', {
    name: 'Abort Upstream on Client Disconnect Globally',
  })
}

beforeEach(() => {
  vi.spyOn(api, 'put').mockResolvedValue({ data: { success: true } })
})

test('missing disconnect settings default to off and empty and saving unchanged settings sends no updates', async () => {
  const user = userEvent.setup()
  const toggle = await renderSettings()
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  expect(screen.queryByRole('textbox', { name: 'Customer ID' })).toBeNull()
  expect(screen.getByText('No customer IDs yet')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Add Customer ID' })).toBeEnabled()
  await user.click(screen.getByRole('button', { name: 'Save Changes' }))
  expect(api.put).not.toHaveBeenCalled()
})

test.each([false, true])(
  'global switch initialized to %s saves its opposite only on Save Changes and retains scopes',
  async (initial) => {
    const user = userEvent.setup()
    const toggle = await renderSettings(initial, ['customer-a'])
    expect(toggle).toHaveAttribute('aria-checked', String(initial))
    toggle.focus()
    await user.keyboard(' ')
    expect(toggle).toHaveAttribute('aria-checked', String(!initial))
    expect(screen.getByDisplayValue('team-a')).toBeInTheDocument()
    expect(screen.getByDisplayValue('gpt-4o')).toBeInTheDocument()
    expect(
      screen.getByRole('textbox', {
        name: 'Customer ID',
      })
    ).toHaveValue('customer-a')
    expect(api.put).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/api/option/', {
        key: 'client_disconnect_setting.abort_all',
        value: !initial,
      })
    )
    expect(api.put).toHaveBeenCalledTimes(1)
  }
)

test.each(['', '*', 'gpt-4*'])(
  'model scope %j is saved without dropping the required API key name',
  async (model) => {
    await renderSettings(false, ['customer-a'])
    const input = screen.getByRole('textbox', {
      name: 'Model name or prefix (blank or * for all models)',
    })
    fireEvent.change(input, { target: { value: model } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/api/option/', {
        key: 'client_disconnect_setting.rules',
        value: JSON.stringify([{ token_name: 'team-a', model }]),
      })
    )
    expect(api.put).toHaveBeenCalledTimes(1)
  }
)

test('adding and deleting API key rules retains customer IDs and saves the remaining rule', async () => {
  const user = userEvent.setup()
  await renderSettings(false, ['customer-a'])
  const rules = within(
    screen.getByRole('group', {
      name: 'Abort Upstream on Client Disconnect (API Key + Model)',
    })
  )
  await user.click(rules.getByRole('button', { name: 'Add Rule' }))
  await user.type(
    rules.getAllByRole('textbox', { name: 'API Key name (token name)' })[1],
    ' team-b '
  )
  await user.click(rules.getAllByRole('button', { name: 'Delete' })[0])
  expect(screen.getByRole('textbox', { name: 'Customer ID' })).toHaveValue(
    'customer-a'
  )
  expect(api.put).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Save Changes' }))
  await waitFor(() =>
    expect(api.put).toHaveBeenCalledWith('/api/option/', {
      key: 'client_disconnect_setting.rules',
      value: '[{"token_name":"team-b","model":""}]',
    })
  )
  expect(api.put).toHaveBeenCalledTimes(1)
})

test.each([false, true])(
  'saving customer rows with global %s trims, drops blank rows and deduplicates exact strings without changing other scopes',
  async (abortAll) => {
    const user = userEvent.setup()
    const toggle = await renderSettings(abortAll, ['old-customer'])
    const values = [
      ' Customer-A ',
      '',
      'customer-a',
      ' Customer-A ',
      ' literal* ',
      'customer,with,commas',
      '\t ',
    ]
    for (let index = 0; index < values.length; index++) {
      if (index > 0) {
        await user.click(
          screen.getByRole('button', { name: 'Add Customer ID' })
        )
      }
      fireEvent.change(
        screen.getAllByRole('textbox', { name: 'Customer ID' })[index],
        { target: { value: values[index] } }
      )
    }
    expect(
      screen.getAllByRole('textbox', { name: 'Customer ID' })
    ).toHaveLength(7)
    expect(api.put).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save Changes' }))
    await waitFor(() =>
      expect(api.put).toHaveBeenCalledWith('/api/option/', {
        key: 'client_disconnect_setting.customer_ids',
        value: '["Customer-A","customer-a","literal*","customer,with,commas"]',
      })
    )
    expect(api.put).toHaveBeenCalledTimes(1)
    expect(toggle).toHaveAttribute('aria-checked', String(abortAll))
    expect(screen.getByDisplayValue('team-a')).toBeInTheDocument()
    expect(screen.getByDisplayValue('gpt-4o')).toBeInTheDocument()
  }
)

test('deleting a customer row retains the other editable rows and saves only the remaining IDs', async () => {
  const user = userEvent.setup()
  await renderSettings(false, ['customer-a', 'customer-b', 'customer-c'])
  await user.click(
    screen.getAllByRole('button', { name: 'Remove Customer ID' })[1]
  )
  const inputs = screen.getAllByRole('textbox', { name: 'Customer ID' })
  expect(inputs).toHaveLength(2)
  expect(inputs[0]).toHaveValue('customer-a')
  expect(inputs[1]).toHaveValue('customer-c')
  await user.clear(inputs[1])
  await user.type(inputs[1], 'customer-d')
  expect(api.put).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Save Changes' }))
  await waitFor(() =>
    expect(api.put).toHaveBeenCalledWith('/api/option/', {
      key: 'client_disconnect_setting.customer_ids',
      value: '["customer-a","customer-d"]',
    })
  )
  expect(api.put).toHaveBeenCalledTimes(1)
})

test('deleting every customer row saves an empty array without disabling global abort or removing rules', async () => {
  const user = userEvent.setup()
  const toggle = await renderSettings(true, ['customer-a', 'customer-b'])
  await user.click(
    screen.getAllByRole('button', { name: 'Remove Customer ID' })[0]
  )
  await user.click(screen.getByRole('button', { name: 'Remove Customer ID' }))
  expect(screen.queryByRole('textbox', { name: 'Customer ID' })).toBeNull()
  expect(screen.getByText('No customer IDs yet')).toBeInTheDocument()
  expect(api.put).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Save Changes' }))
  await waitFor(() =>
    expect(api.put).toHaveBeenCalledWith('/api/option/', {
      key: 'client_disconnect_setting.customer_ids',
      value: '[]',
    })
  )
  expect(api.put).toHaveBeenCalledTimes(1)
  expect(toggle).toHaveAttribute('aria-checked', 'true')
  expect(screen.getByDisplayValue('team-a')).toBeInTheDocument()
  expect(screen.getByDisplayValue('gpt-4o')).toBeInTheDocument()
})

test('adding empty or whitespace-only customer rows remains a no-op on save', async () => {
  const user = userEvent.setup()
  await renderSettings(false, [])
  await user.click(screen.getByRole('button', { name: 'Add Customer ID' }))
  await user.click(screen.getByRole('button', { name: 'Add Customer ID' }))
  fireEvent.change(screen.getAllByRole('textbox', { name: 'Customer ID' })[1], {
    target: { value: ' \t ' },
  })
  await user.click(screen.getByRole('button', { name: 'Save Changes' }))
  expect(api.put).not.toHaveBeenCalled()
  expect(screen.getAllByRole('textbox', { name: 'Customer ID' })).toHaveLength(
    2
  )
})

test('customer rows have associated help and keyboard add, edit and remove do not submit before Save Changes', async () => {
  const user = userEvent.setup()
  const toggle = await renderSettings()
  const add = screen.getByRole('button', { name: 'Add Customer ID' })
  toggle.focus()
  await user.tab()
  expect(add).toHaveFocus()
  await user.keyboard('{Enter}')
  const input = screen.getByRole('textbox', { name: 'Customer ID' })
  expect(input).toHaveAccessibleDescription(/exact and case-sensitive/)
  toggle.focus()
  await user.tab()
  expect(input).toHaveFocus()
  await user.keyboard('customer-a{Enter}')
  expect(input).toHaveValue('customer-a')
  await user.tab()
  expect(
    screen.getByRole('button', { name: 'Remove Customer ID' })
  ).toHaveFocus()
  await user.tab()
  expect(add).toHaveFocus()
  await user.keyboard(' ')
  const inputs = screen.getAllByRole('textbox', { name: 'Customer ID' })
  expect(inputs).toHaveLength(2)
  inputs[1].focus()
  await user.type(inputs[1], 'customer-b')
  await user.tab()
  await user.keyboard('{Enter}')
  expect(screen.getAllByRole('textbox', { name: 'Customer ID' })).toHaveLength(
    1
  )
  expect(api.put).not.toHaveBeenCalled()
  const save = screen.getByRole('button', { name: 'Save Changes' })
  save.focus()
  await user.keyboard('{Enter}')
  await waitFor(() =>
    expect(api.put).toHaveBeenCalledWith('/api/option/', {
      key: 'client_disconnect_setting.customer_ids',
      value: '["customer-a"]',
    })
  )
})

test('server rejection retains customer IDs and existing scopes, re-enables saving and permits retry', async () => {
  const user = userEvent.setup()
  const errorToast = vi.spyOn(toast, 'error')
  const successToast = vi.spyOn(toast, 'success')
  const toggle = await renderSettings(true, ['old-customer'])
  const input = screen.getByRole('textbox', { name: 'Customer ID' })
  fireEvent.change(input, { target: { value: ' customer-a ' } })
  await user.click(screen.getByRole('button', { name: 'Add Customer ID' }))
  fireEvent.change(screen.getAllByRole('textbox', { name: 'Customer ID' })[1], {
    target: { value: 'customer-a' },
  })
  let rejectSave!: () => void
  vi.mocked(api.put).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        rejectSave = () =>
          resolve({
            data: { success: false, message: 'Customer allowlist rejected' },
          })
      })
  )
  await user.click(screen.getByRole('button', { name: 'Save Changes' }))
  expect(
    await screen.findByRole('button', { name: 'Saving...' })
  ).toBeDisabled()
  rejectSave()
  await waitFor(() =>
    expect(errorToast).toHaveBeenCalledWith('Customer allowlist rejected')
  )
  expect(successToast).not.toHaveBeenCalled()
  const save = await screen.findByRole('button', { name: 'Save Changes' })
  expect(save).toBeEnabled()
  expect(input).toHaveValue(' customer-a ')
  expect(
    screen.getAllByRole('textbox', { name: 'Customer ID' })[1]
  ).toHaveValue('customer-a')
  expect(toggle).toHaveAttribute('aria-checked', 'true')
  expect(screen.getByDisplayValue('team-a')).toBeInTheDocument()
  expect(screen.getByDisplayValue('gpt-4o')).toBeInTheDocument()
  await user.click(save)
  await waitFor(() => expect(successToast).toHaveBeenCalled())
  expect(api.put).toHaveBeenCalledTimes(2)
  expect(api.put).toHaveBeenNthCalledWith(2, '/api/option/', {
    key: 'client_disconnect_setting.customer_ids',
    value: '["customer-a"]',
  })
})
