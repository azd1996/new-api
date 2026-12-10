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
import type { TFunction } from 'i18next'
import { z } from 'zod'

import { CUSTOMER_VALIDATION, getCustomerFormErrorMessages } from '../constants'
import {
  claudeCacheOptimizationSchema,
  sessionIdentitySchema,
  type Customer,
  type CustomerFormData,
} from '../types'

// ============================================================================
// Model Discount Row
// ============================================================================

export type PrefixDiscountRow = {
  prefix: string
  discount: number
}

// ============================================================================
// Form Schema (use getCustomerFormSchema(t) in components for i18n messages)
// ============================================================================

export function getCustomerFormSchema(t: TFunction) {
  const msg = getCustomerFormErrorMessages(t)
  const rule = z.object({
    enabled: z.boolean(),
    model_prefixes: z.array(z.string()),
  })
  const sessionIdentitySource = z.object({
    type: z.enum(['metadata_user_id', 'request_header', 'gjson', 'regex']),
    key: z.string(),
    path: z.string(),
    json_string_field: z.string(),
    pattern: z.string(),
    value_regex: z.string().optional(),
    capture_group: z.number().int().min(0),
  })
  const sessionIdentity = z.object({
    enabled: z.boolean(),
    model_prefixes: z.array(z.string()),
    sources: z.array(sessionIdentitySource),
    transform: z.string(),
    value_regex: z.string(),
    omit_system_prefix: z.boolean().optional(),
    on_empty: z.string(),
    disable_first_message_fallback: z.boolean(),
    ttl_seconds: z.number().int().min(0),
  })
  return z.object({
    customer_id: z
      .string()
      .trim()
      .min(
        CUSTOMER_VALIDATION.CUSTOMER_ID_MIN_LENGTH,
        msg.CUSTOMER_ID_REQUIRED
      ),
    name: z.string(),
    prefix_discounts: z.array(
      z.object({
        prefix: z.string(),
        discount: z.number(),
      })
    ),
    remark: z.string(),
    reject_rectification: z.boolean(),
    claude_cache_optimization: z
      .object({
        force_extended_ttl: rule,
        fix_volatile_breakpoint: rule,
        retain_previous_breakpoint: rule,
        stable_base_breakpoint: rule,
        fallback_cache_breakpoint: rule,
        normalize_content_shape: rule,
      })
      .nullable(),
    session_identity: sessionIdentity.nullable(),
    log_headers: z.string(),
    session_routing_model_prefixes: z.record(z.string(), z.boolean()),
  })
}

export type CustomerFormValues = z.infer<
  ReturnType<typeof getCustomerFormSchema>
>

// ============================================================================
// Form Defaults
// ============================================================================

export const CUSTOMER_FORM_DEFAULT_VALUES: CustomerFormValues = {
  customer_id: '',
  name: '',
  prefix_discounts: [],
  remark: '',
  reject_rectification: false,
  claude_cache_optimization: null,
  session_identity: null,
  log_headers: '',
  session_routing_model_prefixes: {},
}

// ============================================================================
// Form Data Transformation
// ============================================================================

/**
 * Transform form data to API payload. Empty/invalid model discount rows are
 * dropped and the remaining rows are collapsed into a Record<string, number>.
 */
export function transformFormDataToPayload(
  data: CustomerFormValues
): CustomerFormData {
  const prefixDiscounts: Record<string, number> = {}
  for (const row of data.prefix_discounts) {
    const prefix = row.prefix.trim()
    if (!prefix) continue
    if (!Number.isFinite(row.discount) || row.discount <= 0) continue
    prefixDiscounts[prefix] = row.discount
  }

  const logHeaders = [
    ...new Set(
      data.log_headers
        .split('\n')
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name !== '')
    ),
  ]

  return {
    customer_id: data.customer_id.trim(),
    name: data.name,
    remark: data.remark,
    reject_rectification: data.reject_rectification,
    prefix_discounts: prefixDiscounts,
    ...(data.claude_cache_optimization
      ? { claude_cache_optimization: data.claude_cache_optimization }
      : {}),
    ...(data.session_identity
      ? { session_identity: data.session_identity }
      : {}),
    log_headers: logHeaders,
    session_routing_model_prefixes: data.session_routing_model_prefixes,
  }
}

/**
 * Transform customer data to form defaults, hydrating the dynamic prefix
 * discount rows from the Record (sorted by prefix string for stable display).
 */
export function transformCustomerToFormDefaults(
  customer: Customer
): CustomerFormValues {
  const prefixDiscounts = Object.entries(customer.prefix_discounts ?? {})
    .map(([prefix, discount]) => ({ prefix, discount }))
    .sort((a, b) => a.prefix.localeCompare(b.prefix))

  return {
    customer_id: customer.customer_id,
    name: customer.name,
    prefix_discounts: prefixDiscounts,
    remark: customer.remark,
    reject_rectification: customer.reject_rectification ?? false,
    claude_cache_optimization: customer.claude_cache_optimization
      ? claudeCacheOptimizationSchema.parse(customer.claude_cache_optimization)
      : null,
    session_identity: customer.session_identity
      ? sessionIdentitySchema.parse(customer.session_identity)
      : null,
    log_headers: (customer.log_headers ?? []).join('\n'),
    session_routing_model_prefixes:
      customer.session_routing_model_prefixes ?? {},
  }
}
