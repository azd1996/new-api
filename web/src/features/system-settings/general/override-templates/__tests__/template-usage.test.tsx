import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import { OverrideTemplatesSection } from '..'

function renderTemplates() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  render(
    <QueryClientProvider client={client}>
      <OverrideTemplatesSection
        defaultValues={{
          'override_template_setting.param_templates':
            '[{"name":"Shared + default","content":{}}]',
          'override_template_setting.retry_templates':
            '[{"name":"Shared + default","content":[]}]',
          'override_template_setting.request_key_rename_templates': '[]',
        }}
      />
    </QueryClientProvider>
  )
}

afterEach(() => vi.restoreAllMocks())

it('loads the selected template on keyboard activation and includes disabled channels', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({
    data: {
      success: true,
      data: [
        { id: 1, name: 'Primary channel', status: 1 },
        { id: 2, name: 'Disabled channel', status: 2 },
      ],
    },
  })
  const user = userEvent.setup()
  renderTemplates()
  const [trigger] = screen.getAllByRole('button', { name: 'View references' })
  await user.hover(trigger)
  expect(get).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

  trigger.focus()
  await user.keyboard('{Enter}')
  const dialog = await screen.findByRole('dialog', {
    name: 'Channels referencing this template',
  })
  expect(dialog).toHaveAccessibleDescription('Shared + default')
  expect(await within(dialog).findByText('Primary channel')).toBeVisible()
  expect(
    within(dialog).getByRole('row', { name: '2 Disabled channel Disabled' })
  ).toBeVisible()
  expect(get).toHaveBeenCalledWith('/api/option/override_template_usage', {
    params: { kind: 'param', name: 'Shared + default' },
    signal: expect.any(AbortSignal),
  })

  await user.keyboard('{Escape}')
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  await waitFor(() => expect(trigger).toHaveFocus())
})

it('shows a failed query separately from a successful empty result', async () => {
  const get = vi
    .spyOn(api, 'get')
    .mockResolvedValueOnce({
      data: { success: false, message: 'Query failed' },
    })
    .mockResolvedValueOnce({ data: { success: true, data: [] } })
  const user = userEvent.setup()
  renderTemplates()

  const [, trigger] = screen.getAllByRole('button', { name: 'View references' })
  await user.click(trigger)
  const dialog = await screen.findByRole('dialog')
  expect(
    await within(dialog).findByText('Failed to load channel references')
  ).toBeVisible()
  expect(
    within(dialog).queryByText('No channels reference this template.')
  ).not.toBeInTheDocument()
  expect(get).toHaveBeenCalledWith('/api/option/override_template_usage', {
    params: { kind: 'retry', name: 'Shared + default' },
    signal: expect.any(AbortSignal),
  })

  await user.click(within(dialog).getByRole('button', { name: 'Retry' }))
  expect(
    await within(dialog).findByText('No channels reference this template.')
  ).toBeVisible()
})
