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
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { StaticDataTable } from '@/components/data-table'
import { Dialog } from '@/components/dialog'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { getChannelStatusBadge } from '@/features/channels/lib/channel-utils'
import { api } from '@/lib/api'
import {
  getServerErrorMessage,
  requireServerSuccess,
} from '@/lib/server-error-message'

import type { OverrideTemplateKind } from './types'

type TemplateChannel = { id: number; name: string; status: number }
type TemplateUsageResponse = {
  success: boolean
  message: string
  data: TemplateChannel[]
}

type Props = {
  kind: OverrideTemplateKind
  savedName: string
}

export function TemplateUsageDialog(props: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const query = useQuery({
    queryKey: ['override-template-usage', props.kind, props.savedName],
    enabled: open,
    staleTime: 0,
    meta: { errorToast: false },
    queryFn: async ({ signal }) => {
      const response = await api.get<TemplateUsageResponse>(
        '/api/option/override_template_usage',
        { params: { kind: props.kind, name: props.savedName }, signal }
      )
      return requireServerSuccess(response.data).data
    },
  })

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title={t('Channels referencing this template')}
      description={props.savedName}
      contentClassName='sm:max-w-md'
      trigger={
        <Button type='button' variant='ghost' size='sm'>
          {t('View references')}
        </Button>
      }
    >
      {query.isPending && (
        <div role='status'>
          <LoadingState inline size='sm' message={t('Loading...')} />
        </div>
      )}
      {query.isError && (
        <ErrorState
          className='min-h-0'
          title={t('Failed to load channel references')}
          description={getServerErrorMessage(query.error, '') || undefined}
          onRetry={() => void query.refetch()}
        />
      )}
      {query.isSuccess && (
        <StaticDataTable
          data={query.data}
          getRowKey={(channel) => channel.id}
          emptyContent={t('No channels reference this template.')}
          columns={[
            { id: 'id', header: t('ID'), cell: (channel) => channel.id },
            {
              id: 'name',
              header: t('Channel'),
              cellClassName: 'break-all whitespace-normal',
              cell: (channel) => channel.name,
            },
            {
              id: 'status',
              header: t('Status'),
              cell: (channel) => {
                const status = getChannelStatusBadge(channel.status)
                return (
                  <StatusBadge
                    label={t(status.label)}
                    variant={status.variant}
                    copyable={false}
                  />
                )
              },
            },
          ]}
        />
      )}
    </Dialog>
  )
}
