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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Dialog } from '@/components/dialog'
import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { MultiSelect, type Option } from '@/components/multi-select'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { getServerMessage } from '@/lib/server-error-message'

import { getModelChannelOptions, syncModelChannels } from '../../api'
import { modelsQueryKeys } from '../../lib'
import type { Model, ModelSyncResult } from '../../types'

const DEFAULT_CHANNEL_TAG = 'behind-cdnaigw'

interface ModelSyncChannelsDialogProps {
  model: Model
  onClose: () => void
}

export function ModelSyncChannelsDialog(props: ModelSyncChannelsDialogProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [channelTags, setChannelTags] = useState<string[]>([])
  const [channelTypes, setChannelTypes] = useState<string[]>([])
  const [channelIds, setChannelIds] = useState<string[]>([])
  const [result, setResult] = useState<ModelSyncResult | null>(null)
  const defaultTagApplied = useRef(false)

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['models', 'sync-channel-options'],
    queryFn: () => getModelChannelOptions(),
  })
  const options = data?.data
  const tagOptions = useMemo(
    () =>
      (options?.channel_tags ?? []).map((tag) => ({ label: tag, value: tag })),
    [options]
  )
  const typeOptions = useMemo(
    () =>
      (options?.channel_types ?? []).map((channelType) => ({
        label: channelType.label,
        value: String(channelType.type),
      })),
    [options]
  )
  const typeLabels = useMemo(() => {
    const labels = new Map<number, string>()
    for (const channelType of options?.channel_types ?? []) {
      labels.set(channelType.type, channelType.label)
    }
    return labels
  }, [options])
  const channelOptions = useMemo<Option[]>(
    () =>
      (options?.channels ?? []).map((channel) => ({
        label: `#${channel.id} ${channel.name}`,
        value: String(channel.id),
        hint: typeLabels.get(channel.type),
      })),
    [options, typeLabels]
  )

  useEffect(() => {
    if (defaultTagApplied.current || tagOptions.length === 0) return
    defaultTagApplied.current = true
    if (tagOptions.some((option) => option.value === DEFAULT_CHANNEL_TAG)) {
      setChannelTags((previous) =>
        previous.length > 0 ? previous : [DEFAULT_CHANNEL_TAG]
      )
    }
  }, [tagOptions])

  const selectedTypeIds = useMemo(
    () => new Set(channelTypes.map((value) => Number(value))),
    [channelTypes]
  )
  const selectedChannelIds = useMemo(
    () => new Set(channelIds.map((value) => Number(value))),
    [channelIds]
  )
  const matchedChannelIds = useMemo(() => {
    const matched = new Set<number>()
    const hasFilter = channelTags.length > 0 || channelTypes.length > 0
    for (const channel of options?.channels ?? []) {
      const tagMatched =
        channelTags.length === 0 || channelTags.includes(channel.tag ?? '')
      const typeMatched =
        channelTypes.length === 0 || selectedTypeIds.has(channel.type)
      if (hasFilter && tagMatched && typeMatched) {
        matched.add(channel.id)
      }
      if (selectedChannelIds.has(channel.id)) {
        matched.add(channel.id)
      }
    }
    return matched
  }, [options, channelTags, channelTypes, selectedTypeIds, selectedChannelIds])

  const mutation = useMutation({
    mutationFn: async () => {
      const response = await syncModelChannels(props.model.id, {
        channel_tags: channelTags,
        channel_types: channelTypes.map((value) => Number(value)),
        channel_ids: channelIds.map((value) => Number(value)),
      })
      if (!response.success) {
        throw new Error(
          getServerMessage(response) ?? t('Failed to sync model to channels')
        )
      }
      return response.data
    },
    onSuccess: async (syncResult) => {
      await queryClient.invalidateQueries({
        queryKey: modelsQueryKeys.lists(),
      })
      await queryClient.invalidateQueries({ queryKey: ['channels'] })
      if (!syncResult || !syncResult.failed || syncResult.failed.length === 0) {
        toast.success(
          t('Added model to {{count}} channel(s)', {
            count: syncResult?.added_channel_ids.length ?? 0,
          })
        )
        props.onClose()
        return
      }
      setResult(syncResult)
    },
  })

  let errorMessage = mutation.error?.message
  if (isAxiosError(mutation.error)) {
    errorMessage =
      getServerMessage(mutation.error.response?.data) || errorMessage
  }
  const hasTargets =
    channelTags.length > 0 || channelTypes.length > 0 || channelIds.length > 0

  let content: ReactNode
  if (isLoading) {
    content = <LoadingState message={t('Loading channel options...')} />
  } else if (isError) {
    content = (
      <ErrorState
        title={t('Failed to load channel options')}
        description={error?.message}
        onRetry={() => refetch()}
      />
    )
  } else {
    content = (
      <div className='space-y-4'>
        <div className='space-y-2'>
          <Label htmlFor='model-sync-channel-tags'>{t('Channel tags')}</Label>
          <MultiSelect
            id='model-sync-channel-tags'
            options={tagOptions}
            selected={channelTags}
            onChange={setChannelTags}
            placeholder={t('Select tags')}
            disabled={mutation.isPending}
          />
          <p className='text-muted-foreground text-xs'>
            {t('Defaults to {{tag}} when available', {
              tag: DEFAULT_CHANNEL_TAG,
            })}
          </p>
        </div>
        <div className='space-y-2'>
          <Label htmlFor='model-sync-channel-types'>{t('Channel types')}</Label>
          <MultiSelect
            id='model-sync-channel-types'
            options={typeOptions}
            selected={channelTypes}
            onChange={setChannelTypes}
            placeholder={t('Select channel types')}
            disabled={mutation.isPending}
          />
        </div>
        <div className='space-y-2'>
          <Label htmlFor='model-sync-channel-ids'>{t('Channels')}</Label>
          <MultiSelect
            id='model-sync-channel-ids'
            options={channelOptions}
            selected={channelIds}
            onChange={setChannelIds}
            placeholder={t('Select channels')}
            disabled={mutation.isPending}
            maxVisibleChips={5}
          />
        </div>
        <p className='text-sm font-medium'>
          {hasTargets
            ? t('{{count}} channel(s) will receive this model', {
                count: matchedChannelIds.size,
              })
            : t('Select at least one sync target')}
        </p>
        {result && (
          <Alert>
            <AlertTitle>{t('Sync result')}</AlertTitle>
            <AlertDescription>
              <p>
                {t('Added to {{count}} channel(s)', {
                  count: result.added_channel_ids.length,
                })}
              </p>
              <p>
                {t('Skipped {{count}} channel(s) (already present)', {
                  count: result.skipped_channel_ids.length,
                })}
              </p>
              {result.failed && result.failed.length > 0 && (
                <div className='mt-2 space-y-1'>
                  <p className='font-medium'>
                    {t('Failed channels ({{count}})', {
                      count: result.failed.length,
                    })}
                  </p>
                  <ul className='space-y-1 font-mono text-xs'>
                    {result.failed.map((failure) => (
                      <li key={failure.channel_id}>
                        #{failure.channel_id}: {failure.error}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </AlertDescription>
          </Alert>
        )}
        {mutation.isError && (
          <p role='alert' className='text-destructive text-sm'>
            {errorMessage || t('Failed to sync model to channels')}
          </p>
        )}
      </div>
    )
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !mutation.isPending) props.onClose()
      }}
      title={t('Sync "{{name}}" to channels', {
        name: props.model.model_name,
      })}
      description={t(
        'Tags and channel types are combined with AND; explicitly selected channels are always included.'
      )}
      contentClassName='sm:max-w-xl'
      footer={
        <>
          <Button
            variant='outline'
            onClick={props.onClose}
            disabled={mutation.isPending}
          >
            {t('Cancel')}
          </Button>
          <Button
            onClick={() => mutation.mutate()}
            disabled={!hasTargets || mutation.isPending}
          >
            {mutation.isPending ? t('Syncing...') : t('Sync to channels')}
          </Button>
        </>
      }
    >
      {content}
    </Dialog>
  )
}
