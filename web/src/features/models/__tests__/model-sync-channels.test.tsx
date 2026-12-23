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
import type { Row } from '@tanstack/react-table'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { DataTableRowActions } from '../components/data-table-row-actions'
import { ModelSyncChannelsDialog } from '../components/dialogs/model-sync-channels-dialog'
import { ModelsProvider } from '../components/models-provider'
import type { Model } from '../types'

const model: Model = {
  id: 7,
  model_name: 'claude-opus-5',
  status: 1,
  sync_official: 1,
  created_time: 1,
  updated_time: 1,
  name_rule: 0,
}

const channelOptions = {
  success: true,
  data: {
    channels: [
      {
        id: 1,
        name: 'Anthropic tagged',
        type: 14,
        status: 1,
        tag: 'behind-cdnaigw',
      },
      {
        id: 2,
        name: 'OpenAI tagged',
        type: 1,
        status: 1,
        tag: 'behind-cdnaigw',
      },
      { id: 3, name: 'Anthropic other', type: 14, status: 1, tag: 'other-tag' },
      {
        id: 4,
        name: 'Gemini tagged',
        type: 24,
        status: 1,
        tag: 'behind-cdnaigw',
      },
      { id: 5, name: 'Special mapping', type: 14, status: 1, tag: null },
    ],
    channel_types: [
      { type: 14, label: 'Anthropic' },
      { type: 24, label: 'Gemini' },
      { type: 1, label: 'OpenAI' },
    ],
    channel_tags: ['behind-cdnaigw', 'other-tag'],
  },
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const onClose = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <ModelSyncChannelsDialog model={model} onClose={onClose} />
    </QueryClientProvider>
  )
  return { onClose }
}

async function selectFromCombobox(
  user: ReturnType<typeof userEvent.setup>,
  label: string,
  option: string
) {
  await user.click(screen.getByRole('combobox', { name: label }))
  await user.click(screen.getByRole('option', { name: option }))
  // Base UI keeps multiple-select popups open; dismiss it so the dialog
  // becomes interactive again before the form is submitted.
  await user.click(screen.getByRole('combobox', { name: label }))
  await user.keyboard('{Escape}')
}

afterEach(() => {
  cleanup()
  useAuthStore.getState().auth.reset()
  vi.restoreAllMocks()
})

describe('model sync channels dialog', () => {
  it('defaults to the behind-cdnaigw tag, intersects tags with types, and submits the selection', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({
      data: channelOptions,
    })
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: {
          target_channel_ids: [1],
          added_channel_ids: [1],
          skipped_channel_ids: [],
        },
      },
    })
    const { onClose } = mount()
    const user = userEvent.setup()

    expect(get).toHaveBeenCalledWith('/api/models/channel_options')
    expect(
      await screen.findByText('3 channel(s) will receive this model')
    ).toBeVisible()

    await selectFromCombobox(user, 'Select channel types', 'Anthropic')
    expect(
      screen.getByText('1 channel(s) will receive this model')
    ).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Sync to channels' }))

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(post).toHaveBeenCalledWith(
      '/api/models/7/sync_channels',
      {
        sync_targets: {
          channel_tags: ['behind-cdnaigw'],
          channel_types: [14],
          channel_ids: [],
        },
      },
      {
        skipBusinessError: true,
        skipErrorHandler: true,
      }
    )
  })

  it('unions explicitly selected channels with the tag/type intersection', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ data: channelOptions })
    const post = vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: {
          target_channel_ids: [1, 2, 4, 5],
          added_channel_ids: [1, 2, 4, 5],
          skipped_channel_ids: [],
        },
      },
    })
    mount()
    const user = userEvent.setup()

    expect(
      await screen.findByText('3 channel(s) will receive this model')
    ).toBeVisible()

    await selectFromCombobox(user, 'Select channels', '#5 Special mapping')
    expect(
      screen.getByText('4 channel(s) will receive this model')
    ).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Sync to channels' }))
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/api/models/7/sync_channels',
        {
          sync_targets: {
            channel_tags: ['behind-cdnaigw'],
            channel_types: [],
            channel_ids: [5],
          },
        },
        {
          skipBusinessError: true,
          skipErrorHandler: true,
        }
      )
    )
  })

  it('keeps the dialog open and reports channels that failed to update', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ data: channelOptions })
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: {
          target_channel_ids: [1, 2, 4],
          added_channel_ids: [1],
          skipped_channel_ids: [4],
          failed: [{ channel_id: 2, error: 'channel update failed' }],
        },
      },
    })
    const { onClose } = mount()
    const user = userEvent.setup()

    expect(
      await screen.findByText('3 channel(s) will receive this model')
    ).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Sync to channels' }))

    expect(await screen.findByText('Sync result')).toBeVisible()
    expect(screen.getByText('Added to 1 channel(s)')).toBeVisible()
    expect(
      screen.getByText('Skipped 1 channel(s) (already present)')
    ).toBeVisible()
    expect(screen.getByText('Failed channels (1)')).toBeVisible()
    expect(screen.getByText('#2: channel update failed')).toBeVisible()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('shows the translated backend validation error', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ data: channelOptions })
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: false,
        message: 'Channel not found: 99',
        message_key: 'Channel not found: {{ids}}',
        message_params: { ids: '99' },
      },
    })
    mount()
    const user = userEvent.setup()

    expect(
      await screen.findByText('3 channel(s) will receive this model')
    ).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Sync to channels' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Channel not found: 99')
  })

  it('only offers the row action for exact-match models with metadata', () => {
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'admin',
      role: 100,
    })
    const renderRowActions = (rowModel: Model) =>
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <ModelsProvider>
            <DataTableRowActions
              row={{ original: rowModel } as unknown as Row<Model>}
            />
          </ModelsProvider>
        </QueryClientProvider>
      )

    const { unmount } = renderRowActions(model)
    expect(
      screen.getByRole('button', { name: 'Sync to channels' })
    ).toBeEnabled()
    unmount()

    renderRowActions({ ...model, id: 0, name_rule: 0 })
    expect(
      screen.queryByRole('button', { name: 'Sync to channels' })
    ).not.toBeInTheDocument()

    cleanup()
    renderRowActions({ ...model, name_rule: 1 })
    expect(
      screen.getByRole('button', { name: 'Sync to channels' })
    ).toBeDisabled()
  })
})
