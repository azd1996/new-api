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
import { describe, expect, test, vi } from 'vitest'
import z from 'zod'

import { api } from '@/lib/api'

import {
  getAllLogs,
  getUserLogs,
  getLogStats,
  getUserLogStats,
  getLogsAnalysis,
  getLogSessions,
  getSessionCacheRangeAnalysis,
} from '../../api'
import { buildSearchParams } from '../filter'
import { readTokenRangeSearch, tokenRangeSearchFields } from '../token-range'
import { buildApiParams } from '../utils'

const bounds = {
  promptTokensMin: '0',
  promptTokensMax: '100',
  completionTokensMin: '5',
  completionTokensMax: String(Number.MAX_SAFE_INTEGER),
}
const expected = {
  prompt_tokens_min: 0,
  prompt_tokens_max: 100,
  completion_tokens_min: 5,
  completion_tokens_max: Number.MAX_SAFE_INTEGER,
}

describe('usage log token ranges', () => {
  test('route fields preserve numeric zero and malformed text for explicit inline validation', () => {
    expect(
      z
        .object(tokenRangeSearchFields)
        .parse({ promptTokensMin: 0, completionTokensMax: '1e3' })
    ).toMatchObject({ promptTokensMin: '0', completionTokensMax: '1e3' })
  })
  test.each([null, true, [0], { min: 0 }])(
    'keeps malformed URL shape %j editable instead of dropping it or failing the route',
    (value) => {
      const search = z
        .object(tokenRangeSearchFields)
        .parse({ promptTokensMin: value })
      expect(typeof search.promptTokensMin).toBe('string')
      expect(() =>
        buildApiParams({
          page: 1,
          pageSize: 20,
          searchParams: search,
          isAdmin: false,
        })
      ).toThrow('Invalid token range filter')
    }
  )

  test.each(['1e3', '9007199254740991.1', '9007199254740992', '-0'])(
    'preserves raw invalid URL bound %s without numeric coercion',
    (value) => {
      const search = readTokenRangeSearch(
        `?promptTokensMin=${encodeURIComponent(value)}`
      )
      expect(search.promptTokensMin).toBe(value)
      expect(() =>
        buildApiParams({
          page: 1,
          pageSize: 20,
          searchParams: search,
          isAdmin: false,
        })
      ).toThrow('Invalid token range filter')
    }
  )

  test('reads router-serialized zero and refuses duplicated URL bounds', () => {
    expect(readTokenRangeSearch('?promptTokensMin=%220%22')).toEqual({
      promptTokensMin: '0',
    })
    const duplicate = readTokenRangeSearch(
      '?promptTokensMin=0&promptTokensMin=1'
    )
    expect(() =>
      buildApiParams({
        page: 1,
        pageSize: 20,
        searchParams: duplicate,
        isAdmin: false,
      })
    ).toThrow('Invalid token range filter')
  })

  test('preserves zero and both independent inclusive ranges in URL search and API params', () => {
    const search = buildSearchParams(bounds, 'common')
    expect(search).toMatchObject(bounds)
    for (const isAdmin of [true, false]) {
      expect(
        buildApiParams({ page: 1, pageSize: 20, searchParams: search, isAdmin })
      ).toMatchObject(expected)
    }
  })

  test.each([
    { promptTokensMin: '0' },
    { promptTokensMax: '0' },
    { completionTokensMin: '10' },
    { completionTokensMax: '10' },
  ])('preserves an open-ended range %j', (searchParams) => {
    expect(buildSearchParams(searchParams, 'common')).toMatchObject(
      searchParams
    )
    const params = buildApiParams({
      page: 1,
      pageSize: 20,
      searchParams,
      isAdmin: false,
    })
    expect(
      Object.keys(params).filter((key) => key.includes('_tokens_'))
    ).toHaveLength(1)
  })

  test('omits blanks without affecting drawing and task filters', () => {
    const filters = { promptTokensMin: '', completionTokensMax: '' }
    for (const category of ['common', 'drawing', 'task'] as const) {
      expect(buildSearchParams(filters, category)).toEqual({})
    }
    const params = buildApiParams({
      page: 1,
      pageSize: 20,
      searchParams: filters,
      isAdmin: false,
    })
    expect(
      Object.keys(params).filter((key) => key.includes('_tokens_'))
    ).toEqual([])
  })

  test.each(['-1', '1.5', '1e3', '+1', '0x10', 'abc', ' ', '9007199254740992'])(
    'rejects invalid decimal bound %s before building a query',
    (value) => {
      const filters = { promptTokensMin: value }
      expect(() => buildSearchParams(filters, 'common')).toThrow(
        'Invalid token range filter'
      )
      expect(() =>
        buildApiParams({
          page: 1,
          pageSize: 20,
          searchParams: filters,
          isAdmin: true,
        })
      ).toThrow('Invalid token range filter')
    }
  )

  test.each([
    { promptTokensMin: '2', promptTokensMax: '1' },
    { completionTokensMin: '1', completionTokensMax: '0' },
  ])('rejects a reversed range %j', (searchParams) => {
    expect(() =>
      buildApiParams({ page: 1, pageSize: 20, searchParams, isAdmin: true })
    ).toThrow('Invalid token range filter')
  })

  test('serializes all bounds including zero for lists, statistics, analysis and sessions', async () => {
    const get = vi
      .spyOn(api, 'get')
      .mockResolvedValue({ data: { success: true } })
    try {
      const params = buildApiParams({
        page: 1,
        pageSize: 20,
        searchParams: bounds,
        isAdmin: true,
      })
      await getAllLogs(params)
      await getUserLogs(params)
      await getLogStats(params)
      await getUserLogStats(params)
      await getLogsAnalysis(params)
      await getLogSessions(params, true)
      await getLogSessions(params, false)
      await getSessionCacheRangeAnalysis(params)
      expect(get).toHaveBeenCalledTimes(8)
      for (const [url] of get.mock.calls) {
        const query = new URL(String(url), 'http://localhost').searchParams
        for (const [key, value] of Object.entries(expected)) {
          expect(query.get(key)).toBe(String(value))
        }
      }
    } finally {
      get.mockRestore()
    }
  })
})
