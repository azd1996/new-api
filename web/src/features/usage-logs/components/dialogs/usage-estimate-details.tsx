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
import { AlertTriangle, Info } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { LogOtherData } from '../../types'
import { DetailRow, DetailSection } from './log-detail-layout'

type UsageEstimate = NonNullable<
  NonNullable<LogOtherData['admin_info']>['usage_estimate']
>

// Shows which side of a Claude stream's usage the gateway estimated. An
// estimated input is a separate, stronger marker than an estimated output:
// the former means the upstream never reported input usage at all.
export function UsageEstimateDetails(props: { estimate: UsageEstimate }) {
  const { t } = useTranslation()
  const { estimate } = props
  if (!estimate.input_estimated && !estimate.output_estimated) return null

  return (
    <>
      {estimate.input_estimated && (
        <DetailSection
          icon={<AlertTriangle className='size-3.5' aria-hidden='true' />}
          label={t('Input tokens estimated')}
          variant='danger'
        >
          <p className='mb-1 text-xs wrap-break-word'>
            {t(
              'The stream reported no input usage, so the locally counted prompt tokens were billed.'
            )}
          </p>
          <DetailRow
            label={t('Estimated input')}
            value={String(estimate.input_tokens ?? 0)}
            mono
          />
        </DetailSection>
      )}
      {estimate.output_estimated && (
        <DetailSection
          icon={<Info className='size-3.5' aria-hidden='true' />}
          label={t('Output tokens estimated')}
        >
          <p className='mb-1 text-xs wrap-break-word'>
            {t(
              'The upstream output count was missing or incomplete, so the locally counted output tokens were billed.'
            )}
          </p>
          <DetailRow
            label={t('Estimated output')}
            value={`${estimate.upstream_output_tokens ?? 0} → ${estimate.output_tokens ?? 0}`}
            mono
          />
        </DetailSection>
      )}
    </>
  )
}
