import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import type { Customer } from '../../types'
import { CustomersMutateDrawer } from '../customers-mutate-drawer'
import { CustomersProvider } from '../customers-provider'

const makeCustomer = (rejectRectification: boolean): Customer => ({
  id: 1,
  customer_id: 'customer-a',
  name: 'Customer A',
  remark: '',
  prefix_discounts: {},
  reject_rectification: rejectRectification,
  created_time: 0,
  updated_time: 0,
})

function renderDrawer(customer: Customer) {
  const get = vi.spyOn(api, 'get').mockImplementation(async (url) => ({
    data: { success: true, data: url === '/api/customer/1' ? customer : [] },
  }))
  const client = new QueryClient()
  const user = userEvent.setup()
  render(
    <QueryClientProvider client={client}>
      <CustomersProvider>
        <CustomersMutateDrawer
          open
          onOpenChange={vi.fn()}
          currentRow={customer}
        />
      </CustomersProvider>
    </QueryClientProvider>
  )
  return {
    user,
    cleanup: () => {
      client.clear()
      get.mockRestore()
    },
  }
}

const getSwitch = () =>
  screen.getByRole('switch', { name: 'Accept rectification' })

test('enabling rectification requires confirmation and cancelling keeps it off', async () => {
  const { user, cleanup } = renderDrawer(makeCustomer(true))
  try {
    await screen.findByDisplayValue('Customer A')
    const rectificationSwitch = getSwitch()
    expect(rectificationSwitch).toHaveAttribute('aria-checked', 'false')

    await user.click(rectificationSwitch)
    expect(screen.getByText('Enable rectification?')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(
        screen.queryByText('Enable rectification?')
      ).not.toBeInTheDocument()
    )
    expect(getSwitch()).toHaveAttribute('aria-checked', 'false')
  } finally {
    cleanup()
  }
})

test('confirming the dialog enables rectification and disabling it is immediate', async () => {
  const { user, cleanup } = renderDrawer(makeCustomer(true))
  try {
    await screen.findByDisplayValue('Customer A')
    const rectificationSwitch = getSwitch()
    expect(rectificationSwitch).toHaveAttribute('aria-checked', 'false')

    await user.click(rectificationSwitch)
    await user.click(screen.getByRole('button', { name: 'Enable' }))
    await waitFor(() =>
      expect(
        screen.queryByText('Enable rectification?')
      ).not.toBeInTheDocument()
    )
    expect(getSwitch()).toHaveAttribute('aria-checked', 'true')

    await user.click(getSwitch())
    expect(screen.queryByText('Enable rectification?')).not.toBeInTheDocument()
    expect(getSwitch()).toHaveAttribute('aria-checked', 'false')
  } finally {
    cleanup()
  }
})
