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
import z from 'zod'

export const TOKEN_RANGE_PAIRS = [
  { min: 'promptTokensMin', max: 'promptTokensMax' },
  { min: 'completionTokensMin', max: 'completionTokensMax' },
] as const

// Preserve malformed URL bounds for the filter's inline validation rather than
// silently dropping them and querying a broader range. Router numeric values
// (including explicit zero) become editable strings.
const tokenSearchBound = z
  .unknown()
  .transform((value) => {
    if (typeof value === 'string') return value
    return JSON.stringify(value) ?? String(value)
  })
  .optional()
export const tokenRangeSearchFields = {
  promptTokensMin: tokenSearchBound,
  promptTokensMax: tokenSearchBound,
  completionTokensMin: tokenSearchBound,
  completionTokensMax: tokenSearchBound,
}

// Read exact URL values before the router's JSON/number coercion can turn an
// invalid decimal (or an unsafe integer) into a different, valid number.
export function readTokenRangeSearch(
  searchStr: string
): Partial<Record<(typeof TOKEN_RANGE_PAIRS)[number]['min' | 'max'], string>> {
  const query = new URLSearchParams(searchStr)
  const bounds: ReturnType<typeof readTokenRangeSearch> = {}
  for (const pair of TOKEN_RANGE_PAIRS) {
    for (const field of [pair.min, pair.max]) {
      const values = query.getAll(field)
      if (values.length === 0) continue
      if (values.length > 1) {
        bounds[field] = JSON.stringify(values)
        continue
      }
      const raw = values[0]
      let value = raw
      try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed === 'string') value = parsed
      } catch {
        // Plain text is already the editable value.
      }
      bounds[field] = value
    }
  }
  return bounds
}

const tokenBound = z
  .union([z.string(), z.number()])
  .optional()
  .refine((value) => {
    if (value === undefined || value === '') return true
    return (
      /^\d+$/.test(String(value)) &&
      Number.isSafeInteger(Number(value)) &&
      Number(value) >= 0
    )
  }, 'Token bounds must be decimal integers from 0 to 9007199254740991.')
  .transform((value) =>
    value === undefined || value === '' ? undefined : Number(value)
  )

export const tokenRangeSchema = z
  .object({
    promptTokensMin: tokenBound,
    promptTokensMax: tokenBound,
    completionTokensMin: tokenBound,
    completionTokensMax: tokenBound,
  })
  .superRefine((bounds, ctx) => {
    for (const pair of TOKEN_RANGE_PAIRS) {
      const min = bounds[pair.min]
      const max = bounds[pair.max]
      if (min !== undefined && max !== undefined && min > max) {
        for (const field of [pair.min, pair.max]) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: 'Minimum tokens must not exceed maximum tokens.',
          })
        }
      }
    }
  })

export function parseTokenRanges(
  values: unknown
): z.output<typeof tokenRangeSchema> {
  const result = tokenRangeSchema.safeParse(values)
  if (!result.success) throw new Error('Invalid token range filter')
  return result.data
}
