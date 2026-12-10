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
import { useStatus } from '@/hooks/use-status'

import { SettingsPage } from '../components/settings-page'
import type { OperationsSettings } from '../types'
import {
  OPERATIONS_DEFAULT_SECTION,
  getOperationsSectionContent,
  getOperationsSectionMeta,
} from './section-registry.tsx'

const defaultOperationsSettings: OperationsSettings = {
  DefaultCollapseSidebar: false,
  DemoSiteEnabled: false,
  SelfUseModeEnabled: false,
  AllowUnsetModelRatio: false,
  DebugEnabled: false,
  'extended_cache_ttl_setting.rules': [],
  'metadata_injection_disable_setting.rules': [],
  'cache_breakpoint_fix_setting.rules': [],
  'stable_base_breakpoint_setting.rules': [],
  'fallback_cache_breakpoint_setting.rules': [],
  'retain_previous_breakpoint_setting.rules': [],
  'normalize_content_shape_setting.rules': [],
  'prompt_cache_key_injection_setting.rules': [],
  'claude_volatile_tail_pattern_setting.patterns': [],
  'client_disconnect_setting.abort_all': false,
  'client_disconnect_setting.customer_ids': [],
  'client_disconnect_setting.rules': [],
  'debug_scope_setting.rules': [],
  'error_alert_setting.enabled': false,
  'error_alert_setting.rules': [],
  'ai_assistant_setting.enabled': false,
  'ai_assistant_setting.group': '',
  'ai_assistant_setting.default_model': '',
  'ai_assistant_setting.timeout_seconds': 60,
  'ai_assistant_setting.max_tokens': 2048,
  'ai_assistant_setting.temperature': 0.7,
  'balance_alert_setting.enabled': false,
  'balance_alert_setting.rules': [],
  QuotaRemindEnabled: true,
  QuotaRemindThreshold: '',
  EmailProvider: 'smtp',
  ResendApiKey: '',
  ResendKeyConfigured: false,
  ResendFrom: '',
  SMTPServer: '',
  SMTPPort: '',
  SMTPAccount: '',
  SMTPFrom: '',
  SMTPToken: '',
  SMTPSSLEnabled: false,
  SMTPStartTLSEnabled: false,
  SMTPInsecureSkipVerify: false,
  SMTPForceAuthLogin: false,
  WorkerUrl: '',
  WorkerValidKey: '',
  WorkerAllowHttpImageRequestEnabled: false,
  LogConsumeEnabled: false,
  'log_setting.user_export_enabled': true,
  'log_setting.max_range_days': 365,
  'performance_setting.disk_cache_enabled': false,
  'performance_setting.disk_cache_threshold_mb': 10,
  'performance_setting.disk_cache_max_size_mb': 1024,
  'performance_setting.disk_cache_path': '',
  'performance_setting.monitor_enabled': false,
  'performance_setting.monitor_overload_samples': 3,
  'performance_setting.monitor_cpu_threshold': 90,
  'performance_setting.monitor_memory_threshold': 90,
  'performance_setting.monitor_disk_threshold': 95,
  'perf_metrics_setting.enabled': true,
  'perf_metrics_setting.flush_interval': 5,
  'perf_metrics_setting.bucket_time': 'hour',
  'perf_metrics_setting.retention_days': 0,
}

export function OperationsSettings() {
  const { status } = useStatus()

  return (
    <SettingsPage
      routePath='/_authenticated/system-settings/operations/$section'
      defaultSettings={defaultOperationsSettings}
      defaultSection={OPERATIONS_DEFAULT_SECTION}
      getSectionContent={getOperationsSectionContent}
      getSectionMeta={getOperationsSectionMeta}
      extraArgs={[
        status?.version as string | undefined,
        status?.start_time as number | null | undefined,
      ]}
      loadingMessage='Loading maintenance settings...'
    />
  )
}
