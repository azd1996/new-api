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
 * Type definitions for usage logs
 */
import type { RequestRuleTrace } from '@/features/pricing/lib/billing-expr'
import type { PolicyEvent } from '@/features/system-settings/request-policies/api'

import type { UsageLog } from './data/schema'
// ============================================================================
// Log Category Types
// ============================================================================

/**
 * Log category for different log types
 */
export type LogCategory = 'common' | 'drawing' | 'task'

// ============================================================================
// Filter Types
// ============================================================================

/**
 * Common filters (shared across all log types)
 */
export interface CommonFilters {
  startTime?: Date
  endTime?: Date
  channel?: string
}

export type LogFilterOperator = 'include' | 'exclude'

/**
 * Common logs specific filters
 */
export interface CommonLogFilters extends CommonFilters {
  promptTokensMin?: string
  promptTokensMax?: string
  completionTokensMin?: string
  completionTokensMax?: string
  model?: string
  modelOp?: LogFilterOperator
  token?: string
  tokenOp?: LogFilterOperator
  group?: string
  groupOp?: LogFilterOperator
  username?: string
  usernameOp?: LogFilterOperator
  channelOp?: LogFilterOperator
  requestId?: string
  upstreamRequestId?: string
  // Extra server-side log filters (backend LogFilter supports these columns).
  sessionId?: string
  downstreamRequestId?: string
  downstreamTraceTag?: string
  customerName?: string
  customerId?: string
  // Cluster node that served the request (admin only).
  node?: string
  nodeOp?: LogFilterOperator
  // Where the request's session id was derived from (admin only).
  sessionIdSource?: string
  sessionIdSourceOp?: LogFilterOperator
  // Error logs only: 'true' / 'false'; undefined means no filter.
  retryTriggered?: 'true' | 'false'
  // Substring of the matched retry-override rule description (admin only).
  retryRule?: string
  retryRuleOp?: LogFilterOperator
  statusCode?: string
  errorKeyword?: string
  // Detailed-error-stats drill-down (module K). errorSignatureHash is the
  // indexed backend filter; errorSignature is a human-readable label only.
  errorSignatureHash?: string
  errorSignature?: string
  // Request adjustments that actually took effect, as comma-separated tokens
  // (admin-only). Mirrors other.admin_info.adjust_flags.
  adjustFlags?: string
  adjustFlagsOp?: LogFilterOperator
}

/**
 * Drawing logs specific filters
 */
export interface DrawingLogFilters extends CommonFilters {
  mjId?: string
}

/**
 * Task logs specific filters
 */
export interface TaskLogFilters extends CommonFilters {
  taskId?: string
}

/**
 * Union type for all log filters
 */
export type LogFilters = CommonLogFilters | DrawingLogFilters | TaskLogFilters

// ============================================================================
// Common Logs Additional Types
// ============================================================================

/**
 * Parsed data from the 'other' field in usage logs
 */
export interface ChannelAffinityInfo {
  rule_name?: string
  selected_group?: string
  key_source?: string
  key_path?: string
  key_key?: string
  key_hint?: string
  key_fp?: string
  using_group?: string
}

export const USAGE_BILLING_PATH = {
  LOCAL: 'local',
  UPSTREAM: 'upstream',
  OPENAI: 'billing-usage-openai',
  OPENAI_ESTIMATED: 'billing-usage-openai-estimated',
  ANTHROPIC: 'billing-usage-anthropic',
  ANTHROPIC_ESTIMATED: 'billing-usage-anthropic-estimated',
  GEMINI: 'billing-usage-gemini',
  GEMINI_ESTIMATED: 'billing-usage-gemini-estimated',
} as const

export type UsageBillingPath =
  (typeof USAGE_BILLING_PATH)[keyof typeof USAGE_BILLING_PATH]

export interface ToolSurchargeItem {
  name: string
  count: number
  price: number
}

export type UsageCheckField =
  | 'input_tokens'
  | 'cache_creation_input_tokens'
  | 'cache_read_input_tokens'
  | 'ephemeral_5m_input_tokens'
  | 'ephemeral_1h_input_tokens'

// Input side of one usage report in a Claude stream. A field the report left
// out is absent here and counts as 0.
export type UsageCheckReport = Partial<Record<UsageCheckField, number>>

export interface LogOtherData {
  admin_info?: {
    request_policy?: PolicyEvent[]
    is_multi_key?: boolean
    multi_key_index?: number
    use_channel?: number[]
    local_count_tokens?: boolean
    usage_billing_path?: UsageBillingPath | string
    channel_affinity?: ChannelAffinityInfo
    // Top-up audit fields (type=1, admin only)
    payment_method?: string
    callback_payment_method?: string
    caller_ip?: string
    server_ip?: string
    version?: string
    node_name?: string
    // Operator identity for audit logs (type=3, admin only)
    admin_username?: string
    admin_id?: number | string
    admin_role?: number
    auth_method?: 'session' | 'access_token' | string
    // Quota saturation marker: set when a quota conversion clamped at the
    // supported single-request bound (overflow/underflow) or hit a NaN fallback while computing
    // this request's charge. Admin-only (nested under admin_info).
    quota_saturation?: {
      op: string
      kind: 'overflow' | 'underflow' | 'nan'
      original: number
      clamped: number
    }
    // Claude stream usage check marker: set when message_delta reported input
    // usage that differs from message_start (tampered) or left out input usage
    // that message_start reported (unreported). Diagnostic only; billing is
    // unchanged. Admin-only (nested under admin_info).
    usage_check?: {
      start: UsageCheckReport
      delta: UsageCheckReport
      tampered?: UsageCheckField[] | null
      unreported?: UsageCheckField[] | null
    }
    // Claude stream usage estimate marker: the gateway billed locally counted
    // tokens for a side the upstream did not report. input_estimated means the
    // stream never reported input usage (e.g. the client left before
    // message_start); output_estimated means the upstream input was billed but
    // the output count was estimated. Admin-only (nested under admin_info).
    usage_estimate?: {
      input_estimated?: boolean
      input_tokens?: number
      output_estimated?: boolean
      output_tokens?: number
      upstream_output_tokens?: number
    }
    // Reject / intercept reason (admin only)
    reject_reason?: string
    // Timing the upstream itself reported (AWS Bedrock invocationMetrics),
    // compared with our own frt / lat to tell upstream slowness from time
    // lost between the gateway and the upstream. Admin only.
    upstream_latency?: {
      source?: string
      frt_ms?: number
      total_ms?: number
    }
    task_plugin?: TaskPluginInfo
    // Set when a process shutdown force-cancelled this request.
    process_shutdown?: {
      instance: string
      batch_id: string
      /** Unix timestamp in seconds. */
      at: number
      reason: 'shutdown_timeout' | string
    }
    // Proxy actually used for the upstream request (url may carry credentials).
    proxy?: {
      alias?: string
      url?: string
    }
    // Error logs: whether this failed attempt fired an error-triggered retry.
    retry_triggered?: boolean
    // Tokens of the request adjustments that actually took effect (admin-only).
    adjust_flags?: string[]
    // Retry-override audit (type=8) and the matching rule on error logs.
    retry_override?: {
      action?: string
      rule_ids?: number[]
      rule_descriptions?: string[]
      status_code?: number
      relay_format?: string
      error_message?: string
      rewrites_count?: number
      rewrites?: string[]
    }
    // Decoded from the downstream gateway x-bce-aigw-trace-tag header. The raw
    // value is kept whenever the header was sent; ids need a valid key.
    downstream_trace_tag?: string
    downstream_request_id?: string
    customer_id?: string
    customer_name?: string
    // Admin-configured downstream request headers recorded with each log,
    // keyed by lowercased header name.
    request_headers?: Record<string, string>
    upstream_response_headers?: Record<
      string,
      { status: 'received' | 'missing' | 'unavailable'; values?: string[] }
    >
    channel_upstream_response_headers?: Record<
      string,
      { status: 'received' | 'missing' | 'unavailable'; values?: string[] }
    >
    customer_upstream_response_headers?: Record<
      string,
      { status: 'received' | 'missing' | 'unavailable'; values?: string[] }
    >
  }
  // Legacy (pre-column) downstream trace-tag storage: older app versions wrote
  // these at the top level of `other`; read as a fallback for old logs.
  downstream_trace_tag?: string
  downstream_request_id?: string
  customer_id?: string
  customer_name?: string
  root_info?: {
    task_plugin?: TaskPluginRuntimeInfo
    upstream_task_id?: string
    node_name?: string
  }
  // Structured log content: English source keys plus params, rendered in the
  // viewer's language. `content` keeps the English text for older clients.
  content_parts?: {
    key: string
    params?: Record<string, string | number | boolean>
  }[]
  // Language-independent operation descriptor (audit/login logs).
  // Frontend renders localized content from action + params via i18n templates.
  op?: {
    action?: string
    params?: Record<string, string | number | boolean | string[]>
  }
  // Operation audit details written by the admin-audit fallback in authHelper (type=3, admin only)
  audit_info?: {
    method?: string
    route?: string
    path?: string
    status?: number
    success?: boolean
    params?: Record<string, string>
  }
  // Login audit fields (type=7); visible to the log owner
  login_method?: string
  user_agent?: string
  request_path?: string
  request_conversion?: string[]
  ws?: boolean
  audio?: boolean
  audio_input?: number
  audio_output?: number
  text_input?: number
  text_output?: number
  cache_tokens?: number
  image_cache_tokens?: number
  billing_tokens?: Record<string, number>
  cache_creation_tokens?: number
  cache_creation_tokens_5m?: number
  cache_creation_tokens_1h?: number
  cache_creation_tokens_12h?: number
  claude?: boolean
  model_ratio?: number
  completion_ratio?: number
  model_price?: number
  group_ratio?: number
  user_group_ratio?: number
  // Set when the customer-series discount lookup found no matching series and
  // the backend fell back to a discount of 1 (no discount applied).
  customer_discount_fallback?: boolean
  cache_ratio?: number
  cache_creation_ratio?: number
  cache_creation_ratio_5m?: number
  cache_creation_ratio_1h?: number
  cache_creation_ratio_12h?: number
  is_model_mapped?: boolean
  upstream_model_name?: string
  // Diagnostic only. Whether the names disagree is derived in the UI via
  // isResponseModelMismatch so old rows follow the current comparison rule.
  response_model?: {
    requested_model: string
    upstream_model: string
    returned_model: string
  }
  audio_ratio?: number
  audio_completion_ratio?: number
  frt?: number
  // Total request latency in ms (same basis as frt). Used to recompute the
  // pure-generation throughput window when whole-second use_time underflows.
  lat?: number
  // Where the session id was derived from (header/body/etc.), annotated on the
  // log detail next to the Session ID.
  session_id?: string
  session_id_source?: string
  // Tiered (expression-based) billing fields, set by backend when
  // billing_mode === 'tiered_expr'. expr_b64 is the base64-encoded billing
  // expression; the matched tier and request-rule traces come from the actual
  // settlement run.
  billing_mode?: string
  billing_unit?: 'token' | 'request'
  fixed_price?: number
  image_count?: number
  expr_b64?: string
  matched_tier?: string
  request_rules?: RequestRuleTrace[]
  usage_facts?: Record<string, string | number>
  reasoning_effort?: string
  image?: boolean
  image_ratio?: number
  image_output?: number
  web_search?: boolean
  web_search_call_count?: number
  web_search_price?: number
  file_search?: boolean
  file_search_call_count?: number
  file_search_price?: number
  tool_surcharges?: ToolSurchargeItem[]
  audio_input_seperate_price?: boolean
  audio_input_token_count?: number
  audio_input_price?: number
  image_generation_call?: boolean
  image_generation_call_price?: number
  image_generation_call_count?: number
  is_system_prompt_overwritten?: boolean
  po?: string[]
  // Request body key renames applied for the channel ("rename <path> -> <key>").
  request_key_rename?: string[]
  billing_source?: string
  group?: string
  stream_status?: {
    status?: string
    end_reason?: string
    error_count?: number
    end_error?: string
    errors?: string[]
  }
  // Violation fee fields
  violation_fee?: boolean
  violation_fee_code?: string
  violation_fee_marker?: string
  fee_quota?: number
  // Task-related fields (for refund logs, type=6)
  is_task?: boolean
  // The submitting request returned the task result itself (an immediate
  // result, or an OpenAI Images request the gateway waited on).
  task_sync?: boolean
  // The inline result was not persisted, so no artifact can be retrieved.
  result_discarded?: boolean
  task_id?: string
  reason?: string
  // Subscription billing fields
  subscription_plan_id?: string
  subscription_plan_title?: string
  subscription_id?: string
  subscription_pre_consumed?: number
  subscription_post_delta?: number
  subscription_consumed?: number
  subscription_remain?: number
  subscription_total?: number
}

/**
 * Log statistics data
 */
export interface LogStatistics {
  quota: number
  rpm: number
  tpm: number
  // Outcome counts behind the error-rate row (admin only). The UI derives
  // actual requests, original/actual errors and the two error rates from these.
  consume?: number
  error?: number
  retry_override?: number
  param_override?: number
}

// ============================================================================
// Drawing Logs (MjProxy) Types
// ============================================================================

export interface MidjourneyLog {
  id: number
  user_id: number
  channel_id: number
  code: number
  mj_id: string
  action: string // IMAGINE, UPSCALE, VARIATION, etc. (backend field name)
  submit_time: number // milliseconds
  finish_time?: number // milliseconds
  start_time?: number // milliseconds
  fail_reason?: string
  progress: string
  prompt: string
  prompt_en?: string
  description?: string
  buttons?: string
  properties?: string
  image_url?: string
  status: string // NOT_START, SUBMITTED, IN_PROGRESS, SUCCESS, FAILURE, MODAL
  other?: string
  created_at?: number
  updated_at?: number
}

// ============================================================================
// Task Logs Types
// ============================================================================

export interface TaskLog {
  id: number
  user_id: number
  username?: string
  platform: string // suno, kling, runway, etc.
  task_id: string
  action: string // MUSIC, LYRICS, GENERATE, TEXT_GENERATE, etc.
  channel_id: number
  group: string
  quota: number
  submit_time: number // seconds
  start_time?: number // seconds
  finish_time?: number // seconds
  progress?: string
  progress_message_en?: string
  data?: unknown
  properties?: {
    input?: string
    upstream_model_name?: string
    origin_model_name?: string
  }
  legacy_video_available?: boolean
  // A synchronous result returned inline and never persisted; artifact
  // retrieval is not offered for it.
  result_discarded?: boolean
  fail_reason?: string
  status: string // NOT_START, SUBMITTED, IN_PROGRESS, SUCCESS, FAILURE, QUEUED, UNKNOWN
  admin_info?: {
    request_id?: string
    request_path?: string
    task_plugin?: TaskPluginInfo
  }
  root_info?: {
    task_plugin?: TaskPluginRuntimeInfo
    upstream_task_id?: string
    node_name?: string
  }
  created_at?: number
  updated_at?: number
}

export interface TaskPluginInfo {
  key: string
  name: string
  version?: string
  author?: TaskPluginAuthor
}

export interface TaskPluginAuthor {
  name: string
  url?: string
}

export interface TaskPluginRuntimeInfo {
  key: string
  version: string
  api_version: number
  generation: number
}

export type TaskArtifactType = 'image' | 'video' | 'audio' | 'file'

export interface TaskArtifact {
  key: string
  type: TaskArtifactType
  mime_type?: string
  content_url: string
}

export interface AudioClip {
  clip_id?: string
  id?: string
  title?: string
  tags?: string
  duration?: number
  audio_url?: string
  image_url?: string
  image_large_url?: string
  metadata?: {
    tags?: string
    duration?: number
  }
}

export interface TaskArtifactProjection {
  artifacts: TaskArtifact[]
  legacyContentUrl?: string
  legacyAudioClips?: AudioClip[]
}

export interface TaskArtifactsResponse {
  success: boolean
  message?: string
  code?: string
  data?: {
    artifacts?: unknown
    legacy_content_url?: unknown
    legacy_audio_clips?: unknown
  }
}

// ============================================================================
// Common Log Types
// ============================================================================

export interface TokenRangeParams {
  prompt_tokens_min?: number
  prompt_tokens_max?: number
  completion_tokens_min?: number
  completion_tokens_max?: number
}

export interface GetLogsParams extends TokenRangeParams {
  p?: number
  page_size?: number
  type?: number
  username?: string
  username_op?: LogFilterOperator
  token_name?: string
  token_name_op?: LogFilterOperator
  model_name?: string
  model_name_op?: LogFilterOperator
  start_timestamp?: number
  end_timestamp?: number
  channel?: string
  channel_op?: LogFilterOperator
  group?: string
  group_op?: LogFilterOperator
  request_id?: string
  upstream_request_id?: string
  session_id?: string
  downstream_request_id?: string
  downstream_trace_tag?: string
  customer_name?: string
  customer_id?: string
  node_name?: string
  node_name_op?: LogFilterOperator
  session_id_source?: string
  session_id_source_op?: LogFilterOperator
  retry_triggered?: 'true' | 'false'
  retry_rule?: string
  retry_rule_op?: LogFilterOperator
  request_key_rename?: 'true'
  status_code?: number
  error_keyword?: string
  error_signature_hash?: string
  adjust_flags?: string
  adjust_flags_op?: LogFilterOperator
}

// GetLogsParams plus the session list's own sort params.
export interface GetLogSessionsParams extends GetLogsParams {
  sort_by?: LogSessionSortBy
  sort_order?: LogSessionSortOrder
}

export interface GetLogsResponse {
  success: boolean
  message?: string
  data?: {
    items: UsageLog[] | MidjourneyLog[] | TaskLog[]
    total: number
    page: number
    page_size: number
  }
}

export interface GetLogStatsParams extends TokenRangeParams {
  type?: number
  username?: string
  username_op?: LogFilterOperator
  token_name?: string
  token_name_op?: LogFilterOperator
  model_name?: string
  model_name_op?: LogFilterOperator
  start_timestamp?: number
  end_timestamp?: number
  channel?: string
  channel_op?: LogFilterOperator
  group?: string
  group_op?: LogFilterOperator
  request_id?: string
  upstream_request_id?: string
  session_id?: string
  downstream_request_id?: string
  downstream_trace_tag?: string
  customer_name?: string
  node_name?: string
  node_name_op?: LogFilterOperator
  session_id_source?: string
  session_id_source_op?: LogFilterOperator
  retry_triggered?: 'true' | 'false'
  status_code?: number
  error_keyword?: string
  error_signature_hash?: string
  adjust_flags?: string
  adjust_flags_op?: LogFilterOperator
}

export interface GetLogStatsResponse {
  success: boolean
  message?: string
  data?: LogStatistics
}

// ============================================================================
// Drawing Log Types
// ============================================================================

export interface GetMidjourneyLogsParams {
  p?: number
  page_size?: number
  channel_id?: string
  mj_id?: string
  start_timestamp?: number
  end_timestamp?: number
}

// ============================================================================
// Task Log Types
// ============================================================================

export interface GetTaskLogsParams {
  p?: number
  page_size?: number
  channel_id?: string
  task_id?: string
  start_timestamp?: number
  end_timestamp?: number
}

// ============================================================================
// Fetch Logs Configuration
// ============================================================================

/**
 * Configuration for fetching logs by category
 */
export interface FetchLogsConfig {
  logCategory: LogCategory
  isAdmin: boolean
  page: number
  pageSize: number
  searchParams: Record<string, unknown>
  columnFilters: Array<{ id: string; value: unknown }>
}

// ============================================================================
// Log Analysis Types (prompt-size latency/FRT + cache-hit + success popup)
// ============================================================================

export interface LogAnalysisChannel {
  id: number
  name: string
}

// One latency/FRT cell: aggregated latency and first-response-time in ms.
export interface LogLatencyCell {
  lat: number
  frt: number
  cnt: number
}

export interface LogLatencyBucketRow {
  bucket: string
  total: LogLatencyCell
  channels: LogLatencyCell[]
}

export interface LogLatencyTable {
  buckets: LogLatencyBucketRow[]
}

export interface LogCacheCell {
  gross_rate: number
  eligible_rate: number
  cache_read: number
  input_all: number
  input_eligible: number
  hit: number
  cold_write: number
  too_small: number
  other_miss: number
}

export interface LogCacheTable {
  total: LogCacheCell
  channels: LogCacheCell[]
}

export interface LogSuccessCell {
  total: number
  success: number
  error: number
  retry_override: number
  rate: number
}

export interface LogSuccessTable {
  total: LogSuccessCell
  channels: LogSuccessCell[]
}

export interface LogDriftCell {
  // Consume rows the analysis scanned for this column (the rate denominator).
  requests: number
  // Of those, rows whose returned model matches neither requested nor upstream.
  mismatch: number
  // mismatch / requests; 0 when nothing was scanned.
  rate: number
}

export interface LogDriftTable {
  total: LogDriftCell
  channels: LogDriftCell[]
}

export interface CacheMinTokenRule {
  label: string
  series: string
  min_tokens: number
}

export interface LogAnalysisResult {
  channels: LogAnalysisChannel[]
  bucket_labels: string[]
  latency: {
    mean: LogLatencyTable
    p50: LogLatencyTable
    p90: LogLatencyTable
    p99: LogLatencyTable
  }
  cache: LogCacheTable
  success: LogSuccessTable
  drift: LogDriftTable
  thresholds: CacheMinTokenRule[]
  threshold_default: number
  scanned: number
  truncated: boolean
}

export interface LogAnalysisResponse {
  success: boolean
  message?: string
  data?: LogAnalysisResult
}

// One attempt of a Claude request reduced to its prompt-cache structure:
// per block a hash, kind ("tool", "system.text", "user.tool_result", ...),
// name and byte length. Blocks follow the cache prefix order tools -> system
// -> messages; msg_start holds each message's first block index.
export interface CacheSkeleton {
  ts: string
  end_ts: string
  request_id: string
  attempt: number
  status: string
  node: string
  session_id: string
  lane: string
  channel_id: number
  key_idx: number
  model: string
  param_fp: string
  thinking: string
  effort: string
  blk_hash: string[]
  prefix_hash: string[]
  blk_kind: string[]
  blk_name: string[]
  blk_len: number[]
  msg_start: number[]
  bp_idx: number[]
  bp_ttl: string[]
  fixed: string
  cache_read: number
  cache_creation: number
  input: number
  // 'claude' (explicit cache_control breakpoints) or 'openai' (automatic
  // prefix caching routed by prompt_cache_key).
  provider: string
  // Hex hash of the OpenAI prompt_cache_key; empty when none was sent.
  cache_key_hash?: string
  retention: string
  // OpenAI previous_response_id: earlier turns live upstream.
  parent_request_id: string
}

export interface CacheSkeletonResponse {
  success: boolean
  message?: string
  data?: { enabled: boolean; items: CacheSkeleton[] }
}

// Simulated prompt-cache outcome of one recorded attempt. expected_* are
// token estimates (the turn's input split across blocks by byte share). For
// Claude lanes: the ceiling with the client's breakpoints, with the gateway
// volatile system tail correction, and that correction plus a 1h TTL.
// expected_advanced* separately simulate advancing breakpoints over stable history.
// For OpenAI lanes: the
// prefix-match ceiling, with one prompt_cache_key, and that plus 24h
// retention.
export interface SkeletonTurn {
  losses?: SkeletonLossItem[]
  request_id: string
  ts: string
  status: string
  attempt: number
  channel_id: number
  key_idx: number
  gap_s: number
  total_tokens: number
  actual_read: number
  expected_current: number
  expected_adjusted: number
  expected_adjusted_1h: number
  // Claude breakpoint advancement simulation; absent on older APIs / OpenAI.
  expected_advanced?: number
  expected_advanced_1h?: number
  reason: string
  // First block that differs from the previous turn; -1 when none.
  diverge_idx: number
  tail_volatile: boolean
  cache_key_changed: boolean
  no_cache_key: boolean
  total_bytes: number
  segments: { state: 'same' | 'changed' | 'new'; bytes: number }[] | null
  breakpoints: { offset: number; ttl: string }[] | null
  coverage_available?: boolean
  baseline_covered_bytes?: number
  optimized_covered_bytes?: number
  coverage_delta_bytes?: number
  coverage_total_bytes?: number
}

// Token sums over the successful turns.
export interface SkeletonRates {
  total: number
  actual: number
  current: number
  adjusted: number
  adjusted_1h: number
  advanced?: number
  advanced_1h?: number
}

export interface SkeletonLane {
  loss_summary?: SkeletonLossSummary
  lane: string
  model: string
  provider: string
  turns: SkeletonTurn[]
  summary: SkeletonRates
  coverage?: ByteCacheCoverage
}

export interface ByteCacheCoverage {
  baseline_covered_bytes: number
  optimized_covered_bytes: number
  delta_bytes: number
  total_bytes: number
  comparable_turns: number
}

export interface SessionCacheAnalysisResponse {
  success: boolean
  message?: string
  data?: {
    enabled: boolean
    lanes?: SkeletonLane[]
    loss_summary?: SkeletonLossSummary
    summary?: SkeletonRates
    coverage?: ByteCacheCoverage
    truncated?: boolean
  }
}

export interface SessionCacheRangeAnalysisResponse {
  success: boolean
  message?: string
  data?: {
    enabled: boolean
    actual?: LogCacheCell
    consume_count?: number
    sample_count?: number
    sample_input?: number
    summary?: SkeletonRates
    coverage?: ByteCacheCoverage
    provider?: string
    loss_summary?: SkeletonLossSummary
    truncated?: boolean
    source_stats?: SessionSourceStats
  }
}

export interface SessionSourceSummary {
  session_count: number
  request_count: number
  token_count: number
  cache: LogCacheCell
}

export interface SessionSourceStats {
  content_fallback: SessionSourceSummary
  non_content_fallback: SessionSourceSummary
}

export interface SkeletonLossItem {
  reason: string
  tokens: number
  turns: number
}

// Claude-only, successful analyzable attempts; items partition uncached tokens.
export interface SkeletonLossSummary {
  analyzed_turns: number
  total_tokens: number
  actual_read: number
  uncached_tokens: number
  items: SkeletonLossItem[]
}

// One row of the session view: the consume and error logs sharing a
// session_id. Intervals are seconds between consecutive consume logs.
export interface LogSession {
  session_id: string
  customers?: { customer_id: string; name?: string }[]
  request_count: number
  consume_count: number
  error_count: number
  first_at: number
  last_at: number
  quota: number
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  range_total_tokens: number
  username: string
  user_count: number
  token_name: string
  token_count: number
  model_name: string
  model_count: number
  avg_interval: number
  min_interval: number
  max_interval: number
  cache: LogCacheCell
  truncated?: boolean
}

// Sort key for the session list; 'last_at' (the default) keeps newest
// activity first.
export type LogSessionSortBy = 'last_at' | 'total_tokens' | 'range_total_tokens'
export type LogSessionSortOrder = 'asc' | 'desc'

// Session backfill run of the node that served the request (root only).
export interface LogSessionsBackfillStatus {
  running: boolean
  cutoff: number
  days: number
  done_days: number[] | null
  skipped_days: number[] | null
  last_error?: string
}

export interface LogSessionsBackfillResponse {
  success: boolean
  message?: string
  data?: LogSessionsBackfillStatus
}

export interface GetLogSessionsResponse {
  success: boolean
  message?: string
  data?: {
    // false when the log database is not ClickHouse: no session table exists.
    enabled: boolean
    items: LogSession[]
    total: number
    page: number
    page_size: number
    // Lifetime prompt+completion token sum over every session matching the
    // filter, not only the listed page; used to show each session's share.
    total_tokens_sum?: number
    range_total_tokens_sum?: number
  }
}

// ============================================================================
// User Info Types
// ============================================================================

export interface UserInfo {
  id: number
  username: string
  display_name?: string
  quota: number
  used_quota: number
  request_count: number
  group?: string
  aff_code?: string
  aff_count?: number
  aff_quota?: number
  remark?: string
}
