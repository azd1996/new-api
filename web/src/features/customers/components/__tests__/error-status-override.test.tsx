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
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useForm } from 'react-hook-form'
import { afterEach, expect, it, vi } from 'vitest'

import { Button } from '@/components/ui/button'
import { Form } from '@/components/ui/form'

import {
  CUSTOMER_FORM_DEFAULT_VALUES,
  transformFormDataToPayload,
  type CustomerFormValues,
} from '../../lib/customer-form'
import { CustomerErrorStatusOverride } from '../customer-error-status-override'

afterEach(cleanup)

function OverrideForm(props: { defaults?: CustomerFormValues; onSave: (value: unknown) => void }) {
  const form = useForm<CustomerFormValues>({
    defaultValues: props.defaults ?? {
      ...CUSTOMER_FORM_DEFAULT_VALUES,
      customer_id: 'customer-1',
    },
  })
  return (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit((values) =>
          props.onSave(transformFormDataToPayload(values))
        )}
      >
        <CustomerErrorStatusOverride />
        <Button type='submit'>Save</Button>
      </form>
    </Form>
  )
}

it('is disabled by default and hides configuration fields until enabled', () => {
  render(<OverrideForm onSave={vi.fn()} />)

  expect(
    screen.getByRole('switch', { name: 'Enable error status override' })
  ).not.toBeChecked()
  expect(
    screen.queryByRole('spinbutton', { name: 'Target status code' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('textbox', { name: 'Preserved status codes' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('textbox', { name: 'Model prefixes' })
  ).not.toBeInTheDocument()
})

it('enables the override, edits the target status and submits normalized values', async () => {
  const user = userEvent.setup()
  const onSave = vi.fn()
  render(<OverrideForm onSave={onSave} />)

  await user.click(
    screen.getByRole('switch', { name: 'Enable error status override' })
  )
  const status = screen.getByRole('spinbutton', { name: 'Target status code' })
  expect(status).toHaveValue(400)
  await user.clear(status)
  await user.type(status, '418')
  expect(status).toHaveValue(418)

  const preserve = screen.getByRole('textbox', {
    name: 'Preserved status codes',
  })
  await user.type(preserve, '401, 429, 200, nope')

  const prefixes = screen.getByRole('textbox', { name: 'Model prefixes' })
  await user.type(prefixes, 'claude-\ngpt-')

  await user.click(screen.getByRole('button', { name: 'Save' }))

  await waitFor(() => expect(onSave).toHaveBeenCalled())
  expect(onSave.mock.calls[0][0].error_status_override).toEqual({
    enabled: true,
    status_code: 418,
    preserve: [401, 429],
    model_prefixes: ['claude-', 'gpt-'],
  })
})

it('hydrates a stored override and falls back to 400 for invalid status codes', () => {
  const defaults = {
    ...CUSTOMER_FORM_DEFAULT_VALUES,
    customer_id: 'customer-1',
    error_status_override: {
      enabled: false,
      status_code: 0,
      preserve: '401, 402',
      model_prefixes: 'claude-',
    },
  }
  const onSave = vi.fn()
  render(<OverrideForm defaults={defaults} onSave={onSave} />)

  expect(
    screen.getByRole('switch', { name: 'Enable error status override' })
  ).not.toBeChecked()
  const payload = transformFormDataToPayload(defaults)
  expect(payload.error_status_override).toEqual({
    enabled: false,
    status_code: 400,
    preserve: [401, 402],
    model_prefixes: ['claude-'],
  })
})
