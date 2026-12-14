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
 * Utility functions for usage logs filters
 */
import { LOG_CATEGORY_LABELS } from '../constants'
import type {
  LogCategory,
  LogFilters,
  CommonLogFilters,
  DrawingLogFilters,
  TaskLogFilters,
} from '../types'
import { parseTokenRanges } from './token-range'

// ============================================================================
// Filter Building Functions
// ============================================================================

/**
 * Build search params from filters based on log category
 */
export function buildSearchParams(
  filters: LogFilters,
  logCategory: LogCategory
): Record<string, unknown> {
  const baseParams: Record<string, unknown> = {
    ...(filters.startTime && { startTime: filters.startTime.getTime() }),
    ...(filters.endTime && { endTime: filters.endTime.getTime() }),
    ...(filters.channel && { channel: filters.channel }),
    ...('channelOp' in filters &&
    filters.channelOp &&
    filters.channelOp !== 'include'
      ? { channelOp: filters.channelOp }
      : {}),
  }

  switch (logCategory) {
    case 'common': {
      const commonFilters = filters as CommonLogFilters
      const bounds = parseTokenRanges(commonFilters)
      return {
        ...baseParams,
        ...(bounds.promptTokensMin !== undefined && {
          promptTokensMin: String(bounds.promptTokensMin),
        }),
        ...(bounds.promptTokensMax !== undefined && {
          promptTokensMax: String(bounds.promptTokensMax),
        }),
        ...(bounds.completionTokensMin !== undefined && {
          completionTokensMin: String(bounds.completionTokensMin),
        }),
        ...(bounds.completionTokensMax !== undefined && {
          completionTokensMax: String(bounds.completionTokensMax),
        }),
        ...(commonFilters.model && { model: commonFilters.model }),
        ...(commonFilters.modelOp &&
        commonFilters.modelOp !== 'include' &&
        commonFilters.model
          ? { modelOp: commonFilters.modelOp }
          : {}),
        ...(commonFilters.token && { token: commonFilters.token }),
        ...(commonFilters.tokenOp &&
        commonFilters.tokenOp !== 'include' &&
        commonFilters.token
          ? { tokenOp: commonFilters.tokenOp }
          : {}),
        ...(commonFilters.group && { group: commonFilters.group }),
        ...(commonFilters.groupOp &&
        commonFilters.groupOp !== 'include' &&
        commonFilters.group
          ? { groupOp: commonFilters.groupOp }
          : {}),
        ...(commonFilters.username && { username: commonFilters.username }),
        ...(commonFilters.usernameOp &&
        commonFilters.usernameOp !== 'include' &&
        commonFilters.username
          ? { usernameOp: commonFilters.usernameOp }
          : {}),
        ...(commonFilters.requestId && { requestId: commonFilters.requestId }),
        ...(commonFilters.upstreamRequestId && {
          upstreamRequestId: commonFilters.upstreamRequestId,
        }),
        ...(commonFilters.sessionId && {
          sessionId: commonFilters.sessionId,
        }),
        ...(commonFilters.downstreamRequestId && {
          downstreamRequestId: commonFilters.downstreamRequestId,
        }),
        ...(commonFilters.downstreamTraceTag && {
          downstreamTraceTag: commonFilters.downstreamTraceTag,
        }),
        ...(commonFilters.customerName && {
          customerName: commonFilters.customerName,
        }),
        ...(commonFilters.customerId && {
          customerId: commonFilters.customerId,
        }),
        ...(commonFilters.node && { node: commonFilters.node }),
        ...(commonFilters.nodeOp &&
        commonFilters.nodeOp !== 'include' &&
        commonFilters.node
          ? { nodeOp: commonFilters.nodeOp }
          : {}),
        ...(commonFilters.sessionIdSource && {
          sessionIdSource: commonFilters.sessionIdSource,
        }),
        ...(commonFilters.sessionIdSourceOp &&
        commonFilters.sessionIdSourceOp !== 'include' &&
        commonFilters.sessionIdSource
          ? { sessionIdSourceOp: commonFilters.sessionIdSourceOp }
          : {}),
        ...(commonFilters.retryTriggered && {
          retryTriggered: commonFilters.retryTriggered,
        }),
        ...(commonFilters.retryRule && {
          retryRule: commonFilters.retryRule,
        }),
        ...(commonFilters.retryRuleOp &&
        commonFilters.retryRuleOp !== 'include' &&
        commonFilters.retryRule
          ? { retryRuleOp: commonFilters.retryRuleOp }
          : {}),
        ...(commonFilters.statusCode && {
          statusCode: commonFilters.statusCode,
        }),
        ...(commonFilters.errorKeyword && {
          errorKeyword: commonFilters.errorKeyword,
        }),
        ...(commonFilters.errorSignatureHash && {
          errorSignatureHash: commonFilters.errorSignatureHash,
        }),
        ...(commonFilters.errorSignature && {
          errorSignature: commonFilters.errorSignature,
        }),
        ...(commonFilters.adjustFlags && {
          adjustFlags: commonFilters.adjustFlags,
        }),
        ...(commonFilters.adjustFlagsOp &&
        commonFilters.adjustFlagsOp !== 'include' &&
        commonFilters.adjustFlags
          ? { adjustFlagsOp: commonFilters.adjustFlagsOp }
          : {}),
      }
    }
    case 'drawing': {
      const drawingFilters = filters as DrawingLogFilters
      return {
        ...baseParams,
        ...(drawingFilters.mjId && { filter: drawingFilters.mjId }),
      }
    }
    case 'task': {
      const taskFilters = filters as TaskLogFilters
      return {
        ...baseParams,
        ...(taskFilters.taskId && { filter: taskFilters.taskId }),
      }
    }
    default:
      return baseParams
  }
}

/**
 * Get log category display name
 */
export function getLogCategoryLabel(category: LogCategory): string {
  return LOG_CATEGORY_LABELS[category]
}
