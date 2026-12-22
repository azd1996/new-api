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
import { describe, expect, it } from 'vitest'

import type { Customer } from '../../types'
import {
  CUSTOMER_FORM_DEFAULT_VALUES,
  transformCustomerToFormDefaults,
  transformFormDataToPayload,
} from '../customer-form'

describe('customer log headers form field', () => {
  it('loads the customer response-header switch and submits explicit changes', () => {
    const customer = {
      id: 1,
      customer_id: 'customer-a',
      name: 'Customer A',
      remark: '',
      prefix_discounts: {},
      created_time: 0,
      updated_time: 0,
      reject_rectification: false,
      enable_upstream_response_header_check: true,
    } satisfies Customer
    const formValues = transformCustomerToFormDefaults(customer)

    expect(transformFormDataToPayload(formValues).enable_upstream_response_header_check).toBe(true)
    expect(
      transformFormDataToPayload({
        ...formValues,
        enable_upstream_response_header_check: false,
      }).enable_upstream_response_header_check
    ).toBe(false)
    expect(
      transformCustomerToFormDefaults({
        ...customer,
        enable_upstream_response_header_check: undefined,
      }).enable_upstream_response_header_check
    ).toBe(false)
  })

  it('lowercases, trims and deduplicates header names on submit', () => {
    const payload = transformFormDataToPayload({
      ...CUSTOMER_FORM_DEFAULT_VALUES,
      log_headers: 'X-Session-Id\nx-session-id\n  Agent-Session-Id  \n\n',
    })

    expect(payload.log_headers).toEqual(['x-session-id', 'agent-session-id'])
  })

  it('hydrates the textarea from the stored header list', () => {
    const customer = {
      id: 1,
      customer_id: 'customer-a',
      name: 'Customer A',
      remark: '',
      prefix_discounts: {},
      created_time: 0,
      updated_time: 0,
      reject_rectification: false,
      claude_cache_optimization: null,
      session_identity: null,
      log_headers: ['x-session-id', 'agent-session-id'],
      session_routing_model_prefixes: {},
      error_status_override: {
        enabled: true,
        status_code: 418,
        preserve: [401, 429],
        model_prefixes: ['claude-', 'gpt-'],
      },
    } satisfies Customer

    expect(transformCustomerToFormDefaults(customer).log_headers).toBe(
      'x-session-id\nagent-session-id'
    )
  })

  it('hydrates the error status override from stored arrays and submits normalized values', () => {
    const customer = {
      id: 1,
      customer_id: 'customer-a',
      name: 'Customer A',
      remark: '',
      prefix_discounts: {},
      created_time: 0,
      updated_time: 0,
      reject_rectification: false,
      claude_cache_optimization: null,
      session_identity: null,
      log_headers: [],
      session_routing_model_prefixes: {},
      error_status_override: {
        enabled: true,
        status_code: 418,
        preserve: [401, 429],
        model_prefixes: ['claude-', 'gpt-'],
      },
    } satisfies Customer

    const formValues = transformCustomerToFormDefaults(customer)
    expect(formValues.error_status_override).toEqual({
      enabled: true,
      status_code: 418,
      preserve: '401, 429',
      model_prefixes: 'claude-\ngpt-',
    })

    const payload = transformFormDataToPayload(formValues)
    expect(payload.error_status_override).toEqual({
      enabled: true,
      status_code: 418,
      preserve: [401, 429],
      model_prefixes: ['claude-', 'gpt-'],
    })
  })

  it('drops invalid preserve codes and out-of-range target statuses', () => {
    const payload = transformFormDataToPayload({
      ...CUSTOMER_FORM_DEFAULT_VALUES,
      error_status_override: {
        enabled: true,
        status_code: 200,
        preserve: '401, 200, 600, nope',
        model_prefixes: '',
      },
    })

    expect(payload.error_status_override).toEqual({
      enabled: true,
      status_code: 400,
      preserve: [401],
      model_prefixes: [],
    })
  })
})
