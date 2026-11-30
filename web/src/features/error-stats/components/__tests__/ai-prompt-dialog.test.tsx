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
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import { ErrorSignatureAIPromptDialog } from '../error-signature-ai-prompt-dialog'

const defaultPrompt = `Default guidance with capture-and-replace examples.`
const customPrompt = 'Custom guidance: always use ${1}*${2} templates.'

function mockPromptApi() {
  const put = vi.spyOn(api, 'put').mockResolvedValue({
    data: {
      success: true,
      data: { prompt: customPrompt, default_prompt: defaultPrompt },
    },
  })
  vi.spyOn(api, 'get').mockResolvedValue({
    data: {
      success: true,
      data: { prompt: customPrompt, default_prompt: defaultPrompt },
    },
  })
  return put
}

function renderPromptDialog() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <ErrorSignatureAIPromptDialog open onOpenChange={vi.fn()} />
    </QueryClientProvider>
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ErrorSignatureAIPromptDialog', () => {
  it('loads the effective prompt and saves edits', async () => {
    const put = mockPromptApi()
    renderPromptDialog()

    const textarea = await screen.findByRole('textbox', { name: 'AI prompt' })
    expect(textarea).toHaveValue(customPrompt)
    expect(
      screen.getByText(
        /normalizes to `No available capacity for model \* right now`/u
      )
    ).toBeVisible()

    await userEvent.type(textarea, ' (edited)')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(put).toHaveBeenCalledWith(
      '/api/log/error-signature-rules/ai-prompt',
      {
        prompt: `${customPrompt} (edited)`,
      }
    )
  })

  it('restores the built-in default without saving', async () => {
    mockPromptApi()
    renderPromptDialog()

    const textarea = await screen.findByRole('textbox', { name: 'AI prompt' })
    expect(textarea).toHaveValue(customPrompt)

    await userEvent.click(
      screen.getByRole('button', { name: 'Reset to default' })
    )
    expect(textarea).toHaveValue(defaultPrompt)
  })
})
