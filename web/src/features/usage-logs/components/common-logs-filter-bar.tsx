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
import { useQueryClient, useIsFetching, useQuery } from '@tanstack/react-query'
import { useNavigate, getRouteApi } from '@tanstack/react-router'
import type { Table } from '@tanstack/react-table'
import { Eye, EyeOff } from 'lucide-react'
import { useState, useCallback, useMemo, useId } from 'react'
import { useTranslation } from 'react-i18next'

import { MultiSelect } from '@/components/multi-select'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { getEnabledModels } from '@/features/channels/api'
import { CustomerFilterCombobox } from '@/features/customers/components/customer-filter-combobox'
import { getGroups } from '@/features/users/api'
import { useMediaQuery } from '@/hooks'
import { getUserGroups } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import { getLogNodes } from '../api'
import {
  ADJUSTMENT_OPTIONS,
  LOG_TYPE_ALL_VALUE,
  LOG_TYPE_FILTERS,
  SESSION_ID_SOURCE_OPTIONS,
} from '../constants'
import { buildSearchParams } from '../lib/filter'
import { TOKEN_RANGE_PAIRS, tokenRangeSchema } from '../lib/token-range'
import { getDefaultTimeRange } from '../lib/utils'
import type { CommonLogFilters, LogFilterOperator } from '../types'
import { CommonLogsStats } from './common-logs-stats'
import { CompactDateTimeRangePicker } from './compact-date-time-range-picker'
import { ExportLogsDialog } from './dialogs/export-logs-dialog'
import { LogAnalysisDialog } from './log-analysis-dialog'
import {
  LogsFilterField,
  LogsFilterInput,
  LogsFilterRow,
  LogsFilterToolbar,
} from './logs-filter-toolbar'
import { useLogsViewScope, useUsageLogsContext } from './usage-logs-provider'

const route = getRouteApi('/_authenticated/usage-logs/$section')

const RETRY_TRIGGERED_ALL = 'all'

type LogTypeValue = (typeof LOG_TYPE_FILTERS)[number]['value']
const logTypeValueSet = new Set<string>(
  LOG_TYPE_FILTERS.map((type) => type.value)
)

type CommonLogDraft = {
  sourceKey: string
  filters: CommonLogFilters
  logType: LogTypeValue
}

function isLogTypeValue(value: string): value is LogTypeValue {
  return logTypeValueSet.has(value)
}

// A multi-value filter is carried as a comma-separated string in the search
// params. These two helpers convert between that wire form and the MultiSelect
// chip array.
function getFilterValues(value: string | undefined): string[] {
  return value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : []
}

function serializeFilterValues(values: string[]): string | undefined {
  const normalized = values.map((value) => value.trim()).filter(Boolean)
  return normalized.length > 0 ? normalized.join(',') : undefined
}

// LogFilterModeButton toggles a field between include (=) and exclude (≠).
function LogFilterModeButton(props: {
  fieldLabel: string
  operator: LogFilterOperator | undefined
  onChange: (operator: LogFilterOperator) => void
}) {
  const { t } = useTranslation()
  const isExclude = props.operator === 'exclude'
  const nextOperator: LogFilterOperator = isExclude ? 'include' : 'exclude'
  const modeLabel = isExclude ? t('Exclude') : t('Equals')
  return (
    <Button
      type='button'
      variant='outline'
      size='icon'
      className='size-8 shrink-0 font-mono text-sm'
      onClick={() => props.onChange(nextOperator)}
      aria-label={`${props.fieldLabel}: ${modeLabel}`}
      title={`${props.fieldLabel}: ${modeLabel}`}
      aria-pressed={isExclude}
    >
      {isExclude ? '≠' : '='}
    </Button>
  )
}

function getLogTypeValue(value: unknown): LogTypeValue {
  return Array.isArray(value) &&
    value.length === 1 &&
    typeof value[0] === 'string' &&
    isLogTypeValue(value[0])
    ? value[0]
    : LOG_TYPE_ALL_VALUE
}

function buildSearchSourceKey(values: {
  startTime?: unknown
  endTime?: unknown
  channel?: unknown
  channelOp?: unknown
  model?: unknown
  modelOp?: unknown
  token?: unknown
  tokenOp?: unknown
  group?: unknown
  groupOp?: unknown
  username?: unknown
  usernameOp?: unknown
  requestId?: unknown
  upstreamRequestId?: unknown
  sessionId?: unknown
  downstreamRequestId?: unknown
  downstreamTraceTag?: unknown
  customerName?: unknown
  customerId?: unknown
  node?: unknown
  nodeOp?: unknown
  sessionIdSource?: unknown
  sessionIdSourceOp?: unknown
  retryTriggered?: unknown
  retryRule?: unknown
  retryRuleOp?: unknown
  statusCode?: unknown
  errorKeyword?: unknown
  errorSignatureHash?: unknown
  errorSignature?: unknown
  adjustFlags?: unknown
  adjustFlagsOp?: unknown
  promptTokensMin?: unknown
  promptTokensMax?: unknown
  completionTokensMin?: unknown
  completionTokensMax?: unknown
  type?: unknown
}) {
  return [
    values.startTime,
    values.endTime,
    values.channel,
    values.channelOp,
    values.model,
    values.modelOp,
    values.token,
    values.tokenOp,
    values.group,
    values.groupOp,
    values.username,
    values.usernameOp,
    values.requestId,
    values.upstreamRequestId,
    values.sessionId,
    values.downstreamRequestId,
    values.downstreamTraceTag,
    values.customerName,
    values.customerId,
    values.node,
    values.nodeOp,
    values.sessionIdSource,
    values.sessionIdSourceOp,
    values.retryTriggered,
    values.retryRule,
    values.retryRuleOp,
    values.statusCode,
    values.errorKeyword,
    values.errorSignatureHash,
    values.errorSignature,
    values.adjustFlags,
    values.adjustFlagsOp,
    values.promptTokensMin,
    values.promptTokensMax,
    values.completionTokensMin,
    values.completionTokensMax,
    Array.isArray(values.type) ? values.type.join(',') : values.type,
  ]
    .map((value) => String(value ?? ''))
    .join('\u001f')
}

interface CommonLogsFilterBarProps<TData> {
  table: Table<TData>
  showStats?: boolean
}

export function CommonLogsFilterBar<TData>(
  props: CommonLogsFilterBarProps<TData>
) {
  const { t } = useTranslation()
  const isMobile = useMediaQuery('(max-width: 640px)')
  const tokenRangeId = useId()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const searchParams = route.useSearch()
  const { isAdminView: isAdmin } = useLogsViewScope()
  const { sensitiveVisible, setSensitiveVisible } = useUsageLogsContext()
  const fetchingLogs = useIsFetching({ queryKey: ['logs'] })
  const { data: adminGroups } = useQuery({
    queryKey: ['groups'],
    queryFn: async () => requireServerSuccess(await getGroups()),
    enabled: isAdmin,
  })
  const { data: userGroups } = useQuery({
    queryKey: ['user-groups'],
    queryFn: async () => requireServerSuccess(await getUserGroups()),
    enabled: !isAdmin,
  })
  const groupOptions = useMemo(() => {
    const groups = isAdmin
      ? (adminGroups?.data ?? [])
      : Object.keys(userGroups?.data ?? {})
    return groups
      .filter((group) => group !== 'auto')
      .map((group) => ({ label: group, value: group }))
  }, [isAdmin, adminGroups, userGroups])

  // Site-wide model candidates sourced from enabled channel abilities (only
  // models actually configured/usable, not the full built-in catalog). The
  // endpoint is admin-only, so the query only runs for the admin view; everyone
  // else still gets a free-text MultiSelect via allowCreate.
  const { data: enabledModels } = useQuery({
    queryKey: ['log-filter-models'],
    queryFn: async () => requireServerSuccess(await getEnabledModels()),
    enabled: isAdmin,
    staleTime: 5 * 60 * 1000,
  })
  const modelOptions = useMemo(
    () =>
      (enabledModels?.data ?? []).map((model) => ({
        label: model,
        value: model,
      })),
    [enabledModels]
  )

  // Known cluster nodes (heartbeat table) as node-filter candidates; free text
  // stays allowed for nodes that have since been removed from the table.
  const { data: logNodes } = useQuery({
    queryKey: ['log-filter-nodes'],
    queryFn: async () => requireServerSuccess(await getLogNodes()),
    enabled: isAdmin,
    staleTime: 5 * 60 * 1000,
  })
  const nodeOptions = useMemo(
    () =>
      (logNodes?.data ?? []).map((node) => ({
        label: node,
        value: node,
      })),
    [logNodes]
  )

  const sessionIdSourceOptions = useMemo(
    () =>
      SESSION_ID_SOURCE_OPTIONS.map((option) => ({
        label: t(option.label),
        value: option.value,
      })),
    [t]
  )

  const adjustmentOptions = useMemo(
    () =>
      ADJUSTMENT_OPTIONS.map((option) => ({
        label: t(option.label),
        value: option.value,
      })),
    [t]
  )

  const searchState = useMemo<CommonLogDraft>(() => {
    const { start, end } = getDefaultTimeRange()
    const sourceValues = {
      startTime: searchParams.startTime,
      endTime: searchParams.endTime,
      channel: searchParams.channel,
      channelOp: searchParams.channelOp,
      model: searchParams.model,
      modelOp: searchParams.modelOp,
      token: searchParams.token,
      tokenOp: searchParams.tokenOp,
      group: searchParams.group,
      groupOp: searchParams.groupOp,
      username: searchParams.username,
      usernameOp: searchParams.usernameOp,
      requestId: searchParams.requestId,
      upstreamRequestId: searchParams.upstreamRequestId,
      sessionId: searchParams.sessionId,
      downstreamRequestId: searchParams.downstreamRequestId,
      downstreamTraceTag: searchParams.downstreamTraceTag,
      customerName: searchParams.customerName,
      customerId: searchParams.customerId,
      node: searchParams.node,
      nodeOp: searchParams.nodeOp,
      sessionIdSource: searchParams.sessionIdSource,
      sessionIdSourceOp: searchParams.sessionIdSourceOp,
      retryTriggered: searchParams.retryTriggered,
      retryRule: searchParams.retryRule,
      retryRuleOp: searchParams.retryRuleOp,
      statusCode: searchParams.statusCode,
      errorKeyword: searchParams.errorKeyword,
      errorSignatureHash: searchParams.errorSignatureHash,
      errorSignature: searchParams.errorSignature,
      adjustFlags: searchParams.adjustFlags,
      adjustFlagsOp: searchParams.adjustFlagsOp,
      type: searchParams.type,
      promptTokensMin: searchParams.promptTokensMin,
      promptTokensMax: searchParams.promptTokensMax,
      completionTokensMin: searchParams.completionTokensMin,
      completionTokensMax: searchParams.completionTokensMax,
    }
    const filters: CommonLogFilters = {
      startTime: searchParams.startTime
        ? new Date(searchParams.startTime)
        : start,
      endTime: searchParams.endTime ? new Date(searchParams.endTime) : end,
      channel: searchParams.channel || undefined,
      channelOp: searchParams.channelOp || 'include',
      model: searchParams.model || undefined,
      modelOp: searchParams.modelOp || 'include',
      token: searchParams.token || undefined,
      tokenOp: searchParams.tokenOp || 'include',
      group: searchParams.group || undefined,
      groupOp: searchParams.groupOp || 'include',
      username: searchParams.username || undefined,
      usernameOp: searchParams.usernameOp || 'include',
      requestId: searchParams.requestId || undefined,
      upstreamRequestId: searchParams.upstreamRequestId || undefined,
      sessionId: searchParams.sessionId || undefined,
      downstreamRequestId: searchParams.downstreamRequestId || undefined,
      downstreamTraceTag: searchParams.downstreamTraceTag || undefined,
      customerName: searchParams.customerName || undefined,
      customerId: searchParams.customerId || undefined,
      node: searchParams.node || undefined,
      nodeOp: searchParams.nodeOp || 'include',
      sessionIdSource: searchParams.sessionIdSource || undefined,
      sessionIdSourceOp: searchParams.sessionIdSourceOp || 'include',
      retryTriggered: searchParams.retryTriggered,
      retryRule: searchParams.retryRule || undefined,
      retryRuleOp: searchParams.retryRuleOp || 'include',
      statusCode: searchParams.statusCode || undefined,
      errorKeyword: searchParams.errorKeyword || undefined,
      errorSignatureHash: searchParams.errorSignatureHash || undefined,
      errorSignature: searchParams.errorSignature || undefined,
      adjustFlags: searchParams.adjustFlags || undefined,
      adjustFlagsOp: searchParams.adjustFlagsOp || 'include',
      promptTokensMin:
        searchParams.promptTokensMin === undefined
          ? undefined
          : String(searchParams.promptTokensMin),
      promptTokensMax:
        searchParams.promptTokensMax === undefined
          ? undefined
          : String(searchParams.promptTokensMax),
      completionTokensMin:
        searchParams.completionTokensMin === undefined
          ? undefined
          : String(searchParams.completionTokensMin),
      completionTokensMax:
        searchParams.completionTokensMax === undefined
          ? undefined
          : String(searchParams.completionTokensMax),
    }
    return {
      sourceKey: buildSearchSourceKey(sourceValues),
      filters,
      logType: getLogTypeValue(searchParams.type),
    }
  }, [
    searchParams.startTime,
    searchParams.endTime,
    searchParams.channel,
    searchParams.channelOp,
    searchParams.model,
    searchParams.modelOp,
    searchParams.token,
    searchParams.tokenOp,
    searchParams.group,
    searchParams.groupOp,
    searchParams.username,
    searchParams.usernameOp,
    searchParams.requestId,
    searchParams.upstreamRequestId,
    searchParams.sessionId,
    searchParams.downstreamRequestId,
    searchParams.downstreamTraceTag,
    searchParams.customerName,
    searchParams.customerId,
    searchParams.node,
    searchParams.nodeOp,
    searchParams.sessionIdSource,
    searchParams.sessionIdSourceOp,
    searchParams.retryTriggered,
    searchParams.retryRule,
    searchParams.retryRuleOp,
    searchParams.statusCode,
    searchParams.errorKeyword,
    searchParams.errorSignatureHash,
    searchParams.errorSignature,
    searchParams.adjustFlags,
    searchParams.adjustFlagsOp,
    searchParams.type,
    searchParams.promptTokensMin,
    searchParams.promptTokensMax,
    searchParams.completionTokensMin,
    searchParams.completionTokensMax,
  ])
  const [draft, setDraft] = useState<CommonLogDraft>(() => searchState)
  const activeDraft =
    draft.sourceKey === searchState.sourceKey ? draft : searchState
  const filters = activeDraft.filters
  const logType = activeDraft.logType
  const tokenRangeValidation = tokenRangeSchema.safeParse(filters)
  const tokenRangeErrors = tokenRangeValidation.error?.flatten().fieldErrors
  const tokenRangeFilterCount = TOKEN_RANGE_PAIRS.filter((pair) =>
    Boolean(filters[pair.min] || filters[pair.max])
  ).length

  const handleChange = useCallback(
    (
      field: keyof CommonLogFilters,
      value: Date | string | LogFilterOperator | undefined
    ) => {
      setDraft((current) => {
        const base =
          current.sourceKey === searchState.sourceKey ? current : searchState
        return {
          sourceKey: searchState.sourceKey,
          filters: { ...base.filters, [field]: value },
          logType: base.logType,
        }
      })
    },
    [searchState]
  )

  const handleApply = useCallback(
    (nextFilters: CommonLogFilters = filters) => {
      if (!tokenRangeSchema.safeParse(nextFilters).success) return false
      const filterParams = buildSearchParams(nextFilters, 'common')
      navigate({
        to: '/usage-logs/$section',
        params: { section: 'common' },
        search: {
          ...filterParams,
          type: [logType],
          page: 1,
        },
      })
      queryClient.invalidateQueries({ queryKey: ['logs'] })
      queryClient.invalidateQueries({ queryKey: ['usage-logs-stats'] })
      return true
    },
    [filters, logType, navigate, queryClient]
  )

  const handleReset = useCallback(() => {
    const { start, end } = getDefaultTimeRange()
    const resetFilters: CommonLogFilters = { startTime: start, endTime: end }
    const resetSearch = {
      type: [LOG_TYPE_ALL_VALUE],
      startTime: start.getTime(),
      endTime: end.getTime(),
    }
    setDraft({
      sourceKey: buildSearchSourceKey(resetSearch),
      filters: resetFilters,
      logType: LOG_TYPE_ALL_VALUE,
    })

    navigate({
      to: '/usage-logs/$section',
      params: { section: 'common' },
      search: {
        page: 1,
        ...resetSearch,
      },
    })
    queryClient.invalidateQueries({ queryKey: ['logs'] })
    queryClient.invalidateQueries({ queryKey: ['usage-logs-stats'] })
  }, [navigate, queryClient])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter') handleApply()
    },
    [handleApply]
  )

  const hasExpandedFilters =
    tokenRangeFilterCount > 0 ||
    !!filters.token ||
    !!filters.username ||
    !!filters.channel ||
    !!filters.requestId ||
    !!filters.upstreamRequestId ||
    !!filters.sessionId ||
    !!filters.downstreamRequestId ||
    !!filters.downstreamTraceTag ||
    !!filters.customerName ||
    !!filters.customerId ||
    !!filters.node ||
    !!filters.sessionIdSource ||
    !!filters.retryTriggered ||
    !!filters.retryRule ||
    !!filters.statusCode ||
    !!filters.errorKeyword ||
    !!filters.errorSignatureHash ||
    !!filters.adjustFlags

  const hasTypeFilter = logType !== LOG_TYPE_ALL_VALUE
  const hasAdditionalFilters =
    !!filters.model || !!filters.group || hasTypeFilter || hasExpandedFilters

  const expandedFilterCount =
    [
      filters.token,
      isAdmin ? filters.username : undefined,
      isAdmin ? filters.channel : undefined,
      filters.requestId,
      filters.upstreamRequestId,
      filters.sessionId,
      isAdmin ? filters.downstreamRequestId : undefined,
      isAdmin ? filters.downstreamTraceTag : undefined,
      isAdmin ? filters.customerName : undefined,
      isAdmin ? filters.customerId : undefined,
      isAdmin ? filters.node : undefined,
      isAdmin ? filters.sessionIdSource : undefined,
      isAdmin ? filters.retryTriggered : undefined,
      isAdmin ? filters.retryRule : undefined,
      filters.statusCode,
      filters.errorKeyword,
      isAdmin ? filters.errorSignatureHash : undefined,
      isAdmin ? filters.adjustFlags : undefined,
    ].filter(Boolean).length + tokenRangeFilterCount
  const logTypeItems = useMemo(
    () =>
      LOG_TYPE_FILTERS.map((type) => ({
        value: type.value,
        label: t(type.label),
        deprecated: type.deprecated,
      })),
    [t]
  )
  const selectedLogType = logTypeItems.find((type) => type.value === logType)
  const retryTriggeredItems = useMemo(
    () => [
      { value: RETRY_TRIGGERED_ALL, label: t('Retry triggered: All') },
      { value: 'true', label: t('Retry triggered: Yes') },
      { value: 'false', label: t('Retry triggered: No') },
    ],
    [t]
  )
  const deprecatedTypeDescription = t(
    'Only used to find historical logs. New records are available in Audit Logs.'
  )

  const statsBar = <CommonLogsStats />
  const sensitiveToggle = (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant='ghost'
            size='icon'
            onClick={() => setSensitiveVisible(!sensitiveVisible)}
            aria-label={sensitiveVisible ? t('Hide') : t('Show')}
            className='text-muted-foreground hover:text-foreground size-7 max-sm:size-11'
          />
        }
      >
        {sensitiveVisible ? <Eye /> : <EyeOff />}
      </TooltipTrigger>
      <TooltipContent>
        {sensitiveVisible ? t('Hide') : t('Show')}
      </TooltipContent>
    </Tooltip>
  )

  const dateRangeFilter = (
    <LogsFilterField>
      <CompactDateTimeRangePicker
        start={filters.startTime}
        end={filters.endTime}
        onChange={({ start, end }) => {
          handleChange('startTime', start)
          handleChange('endTime', end)
          if (isMobile) {
            handleApply({ ...filters, startTime: start, endTime: end })
          }
        }}
      />
    </LogsFilterField>
  )
  const modelFilter = (
    <LogsFilterField>
      <div className='flex min-w-0 gap-1'>
        <MultiSelect
          options={modelOptions}
          selected={getFilterValues(filters.model)}
          onChange={(values) =>
            handleChange('model', serializeFilterValues(values))
          }
          placeholder={t('Model Name')}
          emptyText={t('No option found.')}
          allowCreate
          className='max-h-16 min-h-8 min-w-0 flex-1 overflow-y-auto text-sm leading-5'
        />
        <LogFilterModeButton
          fieldLabel={t('Model Name')}
          operator={filters.modelOp}
          onChange={(value) => handleChange('modelOp', value)}
        />
      </div>
    </LogsFilterField>
  )
  const groupFilter = (
    <LogsFilterField wide>
      <div className='flex min-w-0 gap-1'>
        <MultiSelect
          options={groupOptions}
          selected={getFilterValues(filters.group)}
          onChange={(values) =>
            handleChange('group', serializeFilterValues(values))
          }
          placeholder={t('Group')}
          emptyText={t('No group found.')}
          allowCreate
          className='max-h-16 min-h-8 min-w-0 flex-1 overflow-y-auto text-sm leading-5'
        />
        <LogFilterModeButton
          fieldLabel={t('Group')}
          operator={filters.groupOp}
          onChange={(value) => handleChange('groupOp', value)}
        />
      </div>
    </LogsFilterField>
  )
  const typeFilter = (
    <LogsFilterField>
      <Select
        items={logTypeItems}
        value={logType}
        onValueChange={(value) => {
          const nextLogType =
            value !== null && isLogTypeValue(value) ? value : LOG_TYPE_ALL_VALUE
          setDraft((current) => {
            const base =
              current.sourceKey === searchState.sourceKey
                ? current
                : searchState
            return {
              sourceKey: searchState.sourceKey,
              filters: base.filters,
              logType: nextLogType,
            }
          })
        }}
      >
        <SelectTrigger
          aria-label={t('Type')}
          aria-description={
            selectedLogType?.deprecated ? deprecatedTypeDescription : undefined
          }
        >
          <SelectValue className='min-w-0'>
            <span className='truncate'>
              {selectedLogType?.label ?? t('All Types')}
            </span>
            {selectedLogType?.deprecated && (
              <Badge
                variant='secondary'
                className='h-4 px-1.5 text-[10px] font-normal'
                title={deprecatedTypeDescription}
              >
                {t('Deprecated')}
              </Badge>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          alignItemWithTrigger={false}
          className='max-w-[calc(100vw-2rem)] min-w-52'
        >
          <SelectGroup>
            {LOG_TYPE_FILTERS.map((type) => (
              <SelectItem
                key={type.value}
                value={type.value}
                className='[&_[data-slot=select-item-text]]:items-center'
                aria-description={
                  type.deprecated ? deprecatedTypeDescription : undefined
                }
              >
                {t(type.label)}
                {type.deprecated && (
                  <Badge
                    variant='secondary'
                    className='h-4 px-1.5 text-[10px] font-normal'
                    title={deprecatedTypeDescription}
                  >
                    {t('Deprecated')}
                  </Badge>
                )}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </LogsFilterField>
  )
  const advancedFilters = (
    <>
      <LogsFilterRow>
        {TOKEN_RANGE_PAIRS.map((pair) => {
          const label =
            pair.min === 'promptTokensMin'
              ? t('Input Tokens')
              : t('Output Tokens')
          const error =
            tokenRangeErrors?.[pair.min]?.[0] ??
            tokenRangeErrors?.[pair.max]?.[0]
          const errorId = `${tokenRangeId}-${pair.min}-error`
          return (
            <LogsFilterField key={pair.min} wide>
              <FieldSet className='gap-1'>
                <FieldLegend variant='label' className='mb-0'>
                  {label}
                </FieldLegend>
                <FieldGroup className='grid grid-cols-2 gap-2'>
                  {[pair.min, pair.max].map((field) => {
                    const boundLabel = field === pair.min ? t('Min') : t('Max')
                    const invalid = Boolean(tokenRangeErrors?.[field]?.length)
                    const inputId = `${tokenRangeId}-${field}`
                    return (
                      <Field
                        key={field}
                        data-invalid={invalid}
                        className='min-w-0 gap-1'
                      >
                        <FieldLabel
                          htmlFor={inputId}
                          className='sr-only'
                        >{`${label} ${boundLabel}`}</FieldLabel>
                        <LogsFilterInput
                          id={inputId}
                          inputMode='numeric'
                          placeholder={boundLabel}
                          value={filters[field] ?? ''}
                          onChange={(e) => handleChange(field, e.target.value)}
                          onKeyDown={handleKeyDown}
                          aria-invalid={invalid}
                          aria-describedby={invalid ? errorId : undefined}
                        />
                      </Field>
                    )
                  })}
                </FieldGroup>
                {error && (
                  <FieldError id={errorId}>
                    {error === 'Minimum tokens must not exceed maximum tokens.'
                      ? t('Minimum tokens must not exceed maximum tokens.')
                      : t(
                          'Token bounds must be decimal integers from 0 to 9007199254740991.'
                        )}
                  </FieldError>
                )}
              </FieldSet>
            </LogsFilterField>
          )
        })}
        <p className='text-muted-foreground col-span-full text-xs'>
          {t(
            'Token ranges are inclusive. Leave a bound blank for no limit. Input and output ranges both apply.'
          )}
        </p>
      </LogsFilterRow>
      <LogsFilterRow>
        <LogsFilterField>
          <div className='flex min-w-0 gap-1'>
            <MultiSelect
              options={[]}
              selected={getFilterValues(filters.token)}
              onChange={(values) =>
                handleChange('token', serializeFilterValues(values))
              }
              placeholder={t('Token Name')}
              allowCreate
              renderSelectedSummary={
                sensitiveVisible
                  ? undefined
                  : (values) => '•'.repeat(Math.min(values.length * 4, 12))
              }
              className='max-h-16 min-h-8 min-w-0 flex-1 overflow-y-auto text-sm leading-5'
            />
            <LogFilterModeButton
              fieldLabel={t('Token Name')}
              operator={filters.tokenOp}
              onChange={(value) => handleChange('tokenOp', value)}
            />
          </div>
        </LogsFilterField>
        {isAdmin && (
          <LogsFilterField>
            <div className='flex min-w-0 gap-1'>
              <MultiSelect
                options={[]}
                selected={getFilterValues(filters.username)}
                onChange={(values) =>
                  handleChange('username', serializeFilterValues(values))
                }
                placeholder={t('Username')}
                allowCreate
                renderSelectedSummary={
                  sensitiveVisible
                    ? undefined
                    : (values) => '•'.repeat(Math.min(values.length * 4, 12))
                }
                className='max-h-16 min-h-8 min-w-0 flex-1 overflow-y-auto text-sm leading-5'
              />
              <LogFilterModeButton
                fieldLabel={t('Username')}
                operator={filters.usernameOp}
                onChange={(value) => handleChange('usernameOp', value)}
              />
            </div>
          </LogsFilterField>
        )}
        {isAdmin && (
          <LogsFilterField>
            <div className='flex min-w-0 gap-1'>
              <MultiSelect
                options={[]}
                selected={getFilterValues(filters.channel)}
                onChange={(values) =>
                  handleChange('channel', serializeFilterValues(values))
                }
                placeholder={t('Channel ID')}
                allowCreate
                className='max-h-16 min-h-8 min-w-0 flex-1 overflow-y-auto text-sm leading-5'
              />
              <LogFilterModeButton
                fieldLabel={t('Channel ID')}
                operator={filters.channelOp}
                onChange={(value) => handleChange('channelOp', value)}
              />
            </div>
          </LogsFilterField>
        )}
        <LogsFilterField>
          <LogsFilterInput
            placeholder={t('Request ID')}
            value={filters.requestId || ''}
            onChange={(e) => handleChange('requestId', e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </LogsFilterField>
        <LogsFilterField>
          <LogsFilterInput
            placeholder={t('Upstream Request ID')}
            value={filters.upstreamRequestId || ''}
            onChange={(e) => handleChange('upstreamRequestId', e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </LogsFilterField>
        <LogsFilterField>
          <LogsFilterInput
            placeholder={t('Session ID')}
            value={filters.sessionId || ''}
            onChange={(e) => handleChange('sessionId', e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </LogsFilterField>
        {isAdmin && (
          <LogsFilterField wide>
            <div className='flex min-w-0 gap-1'>
              <MultiSelect
                options={sessionIdSourceOptions}
                selected={getFilterValues(filters.sessionIdSource)}
                onChange={(values) =>
                  handleChange('sessionIdSource', serializeFilterValues(values))
                }
                placeholder={t('Session ID Source')}
                emptyText={t('No option found.')}
                className='max-h-16 min-h-8 min-w-0 flex-1 overflow-y-auto text-sm leading-5'
              />
              <LogFilterModeButton
                fieldLabel={t('Session ID Source')}
                operator={filters.sessionIdSourceOp}
                onChange={(value) => handleChange('sessionIdSourceOp', value)}
              />
            </div>
          </LogsFilterField>
        )}
        {isAdmin && (
          <LogsFilterField wide>
            <div className='flex min-w-0 gap-1'>
              <MultiSelect
                options={adjustmentOptions}
                selected={getFilterValues(filters.adjustFlags)}
                onChange={(values) =>
                  handleChange('adjustFlags', serializeFilterValues(values))
                }
                placeholder={t('Request Adjustments')}
                emptyText={t('No option found.')}
                className='max-h-16 min-h-8 min-w-0 flex-1 overflow-y-auto text-sm leading-5'
              />
              <LogFilterModeButton
                fieldLabel={t('Request Adjustments')}
                operator={filters.adjustFlagsOp}
                onChange={(value) => handleChange('adjustFlagsOp', value)}
              />
            </div>
          </LogsFilterField>
        )}
      </LogsFilterRow>
      <LogsFilterRow>
        {isAdmin && (
          <LogsFilterField wide>
            <div className='flex min-w-0 gap-1'>
              <MultiSelect
                options={nodeOptions}
                selected={getFilterValues(filters.node)}
                onChange={(values) =>
                  handleChange('node', serializeFilterValues(values))
                }
                placeholder={t('Node Name')}
                emptyText={t('No option found.')}
                allowCreate
                className='max-h-16 min-h-8 min-w-0 flex-1 overflow-y-auto text-sm leading-5'
              />
              <LogFilterModeButton
                fieldLabel={t('Node Name')}
                operator={filters.nodeOp}
                onChange={(value) => handleChange('nodeOp', value)}
              />
            </div>
          </LogsFilterField>
        )}
        {isAdmin && (
          <LogsFilterField>
            <Select
              items={retryTriggeredItems}
              value={filters.retryTriggered ?? RETRY_TRIGGERED_ALL}
              onValueChange={(value) =>
                handleChange(
                  'retryTriggered',
                  value === 'true' || value === 'false' ? value : undefined
                )
              }
            >
              <SelectTrigger aria-label={t('Retry triggered')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent alignItemWithTrigger={false}>
                <SelectGroup>
                  {retryTriggeredItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </LogsFilterField>
        )}
        <LogsFilterField>
          <LogsFilterInput
            type='number'
            placeholder={t('Status Code')}
            value={filters.statusCode || ''}
            onChange={(e) => handleChange('statusCode', e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </LogsFilterField>
        <LogsFilterField>
          <LogsFilterInput
            placeholder={t('Error Keyword')}
            value={filters.errorKeyword || ''}
            onChange={(e) => handleChange('errorKeyword', e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </LogsFilterField>
        {isAdmin && (
          <LogsFilterField wide>
            <div className='flex min-w-0 gap-1'>
              <LogsFilterInput
                className='flex-1'
                placeholder={t('Retry Rule')}
                value={filters.retryRule || ''}
                onChange={(e) => handleChange('retryRule', e.target.value)}
                onKeyDown={handleKeyDown}
              />
              <LogFilterModeButton
                fieldLabel={t('Retry Rule')}
                operator={filters.retryRuleOp}
                onChange={(value) => handleChange('retryRuleOp', value)}
              />
            </div>
          </LogsFilterField>
        )}
        {isAdmin && filters.errorSignatureHash && (
          <LogsFilterField>
            <LogsFilterInput
              readOnly
              placeholder={t('Error Signature')}
              value={filters.errorSignature || filters.errorSignatureHash}
            />
          </LogsFilterField>
        )}
      </LogsFilterRow>
      {isAdmin && (
        <LogsFilterRow>
          <LogsFilterField>
            <CustomerFilterCombobox
              field='name'
              value={filters.customerName || ''}
              onValueChange={(value) =>
                handleChange('customerName', value || undefined)
              }
              enabled={isAdmin}
              className='h-8 min-w-0 text-sm leading-5'
            />
          </LogsFilterField>
          <LogsFilterField wide>
            <CustomerFilterCombobox
              field='id'
              value={filters.customerId || ''}
              onValueChange={(value) =>
                handleChange('customerId', value || undefined)
              }
              enabled={isAdmin}
              className='h-8 min-w-0 text-sm leading-5'
            />
          </LogsFilterField>
          <LogsFilterField>
            <LogsFilterInput
              placeholder={t('Downstream Request ID')}
              value={filters.downstreamRequestId || ''}
              onChange={(e) =>
                handleChange('downstreamRequestId', e.target.value)
              }
              onKeyDown={handleKeyDown}
            />
          </LogsFilterField>
          <LogsFilterField>
            <LogsFilterInput
              placeholder={t('Downstream Trace Tag')}
              value={filters.downstreamTraceTag || ''}
              onChange={(e) =>
                handleChange('downstreamTraceTag', e.target.value)
              }
              onKeyDown={handleKeyDown}
            />
          </LogsFilterField>
        </LogsFilterRow>
      )}
    </>
  )

  return (
    <LogsFilterToolbar
      table={props.table}
      compactMobile
      stats={props.showStats === false ? undefined : statsBar}
      actionStart={
        <>
          <LogAnalysisDialog />
          {sensitiveToggle}
        </>
      }
      actionEnd={<ExportLogsDialog />}
      primaryFilters={
        <>
          {dateRangeFilter}
          {modelFilter}
          {groupFilter}
          {typeFilter}
        </>
      }
      advancedFilters={advancedFilters}
      mobilePinnedFilters={dateRangeFilter}
      mobileFilters={
        <>
          {modelFilter}
          {groupFilter}
          {typeFilter}
          {advancedFilters}
        </>
      }
      mobileFilterCount={
        [filters.model, filters.group, hasTypeFilter].filter(Boolean).length +
        expandedFilterCount
      }
      hasAdvancedActiveFilters={hasExpandedFilters}
      advancedFilterCount={expandedFilterCount}
      hasActiveFilters={hasAdditionalFilters}
      validationError={
        !tokenRangeValidation.success ? (
          <FieldError>{t('Invalid token range filter')}</FieldError>
        ) : undefined
      }
      onSearch={() => handleApply()}
      searchLoading={fetchingLogs > 0}
      onReset={handleReset}
    />
  )
}
