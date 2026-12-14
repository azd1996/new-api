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
/**
 * Utility functions for usage logs feature
 */
import {
  getAllLogs,
  getUserLogs,
  getAllMidjourneyLogs,
  getUserMidjourneyLogs,
  getAllTaskLogs,
  getUserTaskLogs,
} from '../api'
import {
  LOG_TYPES,
  DISPLAYABLE_LOG_TYPES,
  TIMING_LOG_TYPES,
  LOG_TYPE_REQUEST_KEY_RENAME_VALUE,
} from '../constants'
import type {
  GetLogsParams,
  GetLogsResponse,
  FetchLogsConfig,
  GetMidjourneyLogsParams,
  GetTaskLogsParams,
} from '../types'
import { parseTokenRanges } from './token-range'

export { buildQueryParams } from './query-params'

// ============================================================================
// Type Checkers & Utilities
// ============================================================================

/**
 * Check if log type is displayable (has detailed info)
 */
export function isDisplayableLogType(type: number): boolean {
  return (DISPLAYABLE_LOG_TYPES as readonly number[]).includes(type)
}

/**
 * Check if log type shows timing info
 */
export function isTimingLogType(type: number): boolean {
  return (TIMING_LOG_TYPES as readonly number[]).includes(type)
}

/**
 * Get log type configuration by type number
 */
export function getLogTypeConfig(type: number) {
  return LOG_TYPES.find((t) => t.value === type) || LOG_TYPES[0]
}

/**
 * Check if log uses per-call billing
 */
export function isPerCallBilling(modelPrice?: number): boolean {
  return (modelPrice ?? 0) > 0
}

/**
 * Get default time range (today 00:00:00 to now + 1 hour)
 */
export function getDefaultTimeRange(): { start: Date; end: Date } {
  const now = new Date()
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const end = new Date(now.getTime() + 3600 * 1000) // +1 hour

  return { start, end }
}

/**
 * Convert milliseconds timestamp to seconds for API
 */
function timestampToSeconds(ms: number): number {
  return Math.floor(ms / 1000)
}

/**
 * Build time range parameters with default values
 * Shared logic for all log types
 */
function buildTimeRangeParams(
  searchParams: Record<string, unknown>,
  useMilliseconds: boolean
): { start_timestamp?: number; end_timestamp?: number } {
  const hasTimeParams = searchParams.startTime ?? searchParams.endTime
  // An indexed precise lookup (request / upstream-request / session id) must
  // not be silently narrowed to the default (today) window when no range is
  // picked.
  const hasIndexedIdentifier = Boolean(
    searchParams.sessionId ||
    searchParams.requestId ||
    searchParams.upstreamRequestId
  )
  const skipDefaultRange = Boolean(hasTimeParams) || hasIndexedIdentifier
  const defaultTimeRange = !skipDefaultRange ? getDefaultTimeRange() : null

  const convertTimestamp = (timestamp: number) =>
    useMilliseconds ? timestamp : timestampToSeconds(timestamp)

  const getTimestamp = (paramTime?: unknown, defaultTime?: Date) => {
    const time = (paramTime as number) || defaultTime?.getTime()
    return time ? convertTimestamp(time) : undefined
  }

  return {
    start_timestamp: getTimestamp(
      searchParams.startTime,
      defaultTimeRange?.start
    ),
    end_timestamp: getTimestamp(searchParams.endTime, defaultTimeRange?.end),
  }
}

/**
 * Build base parameters with time range (for drawing and task logs)
 * @param useMilliseconds - Whether to use millisecond timestamps (true for drawing logs, false for task logs)
 */
export function buildBaseParams(config: {
  page: number
  pageSize: number
  searchParams: Record<string, unknown>
  useMilliseconds?: boolean
}): {
  p: number
  page_size: number
  channel_id?: string
  start_timestamp?: number
  end_timestamp?: number
} {
  const { page, pageSize, searchParams, useMilliseconds = false } = config

  return {
    p: page,
    page_size: pageSize,
    ...(searchParams.channel
      ? {
          channel_id: String(searchParams.channel),
        }
      : {}),
    ...buildTimeRangeParams(searchParams, useMilliseconds),
  }
}

/**
 * Build API params from search params and column filters (for common logs)
 */
export function buildApiParams(config: {
  page: number
  pageSize: number
  searchParams: Record<string, unknown>
  columnFilters?: Array<{ id: string; value: unknown }>
  isAdmin: boolean
}): GetLogsParams {
  const { page, pageSize, searchParams, columnFilters = [], isAdmin } = config
  const bounds = parseTokenRanges(searchParams)

  // Helper to process type parameter (single value from array)
  const processType = (value: unknown): number | undefined => {
    const parseType = (raw: unknown): number | undefined => {
      const type = Number(raw)
      return Number.isFinite(type) ? type : undefined
    }

    if (Array.isArray(value) && value.length === 1) {
      return parseType(value[0])
    }
    if (typeof value === 'string' && value !== '') {
      return parseType(value)
    }
    return undefined
  }

  // Build base params from search params
  const params: GetLogsParams = {
    p: page,
    page_size: pageSize,
    ...(bounds.promptTokensMin !== undefined && {
      prompt_tokens_min: bounds.promptTokensMin,
    }),
    ...(bounds.promptTokensMax !== undefined && {
      prompt_tokens_max: bounds.promptTokensMax,
    }),
    ...(bounds.completionTokensMin !== undefined && {
      completion_tokens_min: bounds.completionTokensMin,
    }),
    ...(bounds.completionTokensMax !== undefined && {
      completion_tokens_max: bounds.completionTokensMax,
    }),
    ...(searchParams.type ? { type: processType(searchParams.type) } : {}),
    ...(Array.isArray(searchParams.type) &&
    searchParams.type.length === 1 &&
    searchParams.type[0] === LOG_TYPE_REQUEST_KEY_RENAME_VALUE
      ? { request_key_rename: 'true' as const }
      : {}),
    ...(searchParams.model
      ? {
          model_name: String(searchParams.model),
          ...(searchParams.modelOp === 'exclude'
            ? { model_name_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...(searchParams.token
      ? {
          token_name: String(searchParams.token),
          ...(searchParams.tokenOp === 'exclude'
            ? { token_name_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...(searchParams.group
      ? {
          group: String(searchParams.group),
          ...(searchParams.groupOp === 'exclude'
            ? { group_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...(isAdmin && searchParams.channel
      ? {
          channel: String(searchParams.channel),
          ...(searchParams.channelOp === 'exclude'
            ? { channel_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...(isAdmin && searchParams.username
      ? {
          username: String(searchParams.username),
          ...(searchParams.usernameOp === 'exclude'
            ? { username_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...(searchParams.requestId
      ? { request_id: String(searchParams.requestId) }
      : {}),
    ...(searchParams.upstreamRequestId
      ? { upstream_request_id: String(searchParams.upstreamRequestId) }
      : {}),
    ...(searchParams.sessionId
      ? { session_id: String(searchParams.sessionId) }
      : {}),
    ...(searchParams.statusCode && Number(searchParams.statusCode)
      ? { status_code: Number(searchParams.statusCode) }
      : {}),
    ...(searchParams.errorKeyword
      ? { error_keyword: String(searchParams.errorKeyword) }
      : {}),
    // Admin-only server-side filters.
    ...(isAdmin && searchParams.downstreamRequestId
      ? { downstream_request_id: String(searchParams.downstreamRequestId) }
      : {}),
    ...(isAdmin && searchParams.downstreamTraceTag
      ? { downstream_trace_tag: String(searchParams.downstreamTraceTag) }
      : {}),
    ...(isAdmin && searchParams.customerName
      ? { customer_name: String(searchParams.customerName) }
      : {}),
    ...(isAdmin && searchParams.customerId
      ? { customer_id: String(searchParams.customerId) }
      : {}),
    ...(isAdmin && searchParams.node
      ? {
          node_name: String(searchParams.node),
          ...(searchParams.nodeOp === 'exclude'
            ? { node_name_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...(isAdmin && searchParams.sessionIdSource
      ? {
          session_id_source: String(searchParams.sessionIdSource),
          ...(searchParams.sessionIdSourceOp === 'exclude'
            ? { session_id_source_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...(isAdmin &&
    (searchParams.retryTriggered === 'true' ||
      searchParams.retryTriggered === 'false')
      ? { retry_triggered: searchParams.retryTriggered }
      : {}),
    ...(isAdmin && searchParams.retryRule
      ? {
          retry_rule: String(searchParams.retryRule),
          ...(searchParams.retryRuleOp === 'exclude'
            ? { retry_rule_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...(isAdmin && searchParams.errorSignatureHash
      ? { error_signature_hash: String(searchParams.errorSignatureHash) }
      : {}),
    ...(isAdmin && searchParams.adjustFlags
      ? {
          adjust_flags: String(searchParams.adjustFlags),
          ...(searchParams.adjustFlagsOp === 'exclude'
            ? { adjust_flags_op: 'exclude' as const }
            : {}),
        }
      : {}),
    ...buildTimeRangeParams(searchParams, false),
  }

  // Override with column filters if present
  if (columnFilters.length > 0) {
    columnFilters.forEach(({ id, value }) => {
      if (value === undefined || value === null || value === '') return

      switch (id) {
        case 'type':
          params.type = processType(value)
          break
        case 'model_name':
          params.model_name = String(value)
          break
        case 'token_name':
          params.token_name = String(value)
          break
        case 'group':
          params.group = String(value)
          break
        case 'channel':
          if (isAdmin) params.channel = String(value)
          break
        case 'username':
          if (isAdmin) params.username = String(value)
          break
      }
    })
  }

  return params
}

// ============================================================================
// Data Fetching
// ============================================================================

/**
 * Fetch logs based on category type
 */
export async function fetchLogsByCategory(
  config: FetchLogsConfig
): Promise<GetLogsResponse> {
  const { logCategory, isAdmin, page, pageSize, searchParams, columnFilters } =
    config

  if (logCategory === 'common') {
    const params = buildApiParams({
      page,
      pageSize,
      searchParams,
      columnFilters,
      isAdmin,
    })
    return isAdmin ? await getAllLogs(params) : await getUserLogs(params)
  }

  // For drawing and task logs
  const baseParams = buildBaseParams({
    page,
    pageSize,
    searchParams,
    useMilliseconds: logCategory === 'drawing',
  })

  const paramsWithFilter = {
    ...baseParams,
    ...(logCategory === 'drawing'
      ? { mj_id: searchParams.filter as string | undefined }
      : {}),
    ...(logCategory === 'task'
      ? { task_id: searchParams.filter as string | undefined }
      : {}),
  }

  if (logCategory === 'drawing') {
    return isAdmin
      ? await getAllMidjourneyLogs(paramsWithFilter as GetMidjourneyLogsParams)
      : await getUserMidjourneyLogs(paramsWithFilter as GetMidjourneyLogsParams)
  }

  // task logs
  return isAdmin
    ? await getAllTaskLogs(paramsWithFilter as GetTaskLogsParams)
    : await getUserTaskLogs(paramsWithFilter as GetTaskLogsParams)
}
