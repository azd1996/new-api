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
import { useFormContext, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import {
  SideDrawerSection,
  SideDrawerSectionHeader,
} from '@/components/drawer-layout'
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

import type { CustomerFormValues } from '../lib/customer-form'

export function CustomerErrorStatusOverride() {
  const { t } = useTranslation()
  const form = useFormContext<CustomerFormValues>()
  const enabled = useWatch({
    control: form.control,
    name: 'error_status_override.enabled',
  })
  const targetStatusCode = useWatch({
    control: form.control,
    name: 'error_status_override.status_code',
  })

  return (
    <SideDrawerSection>
      <SideDrawerSectionHeader
        title={t('Error status override')}
        description={t(
          'Rewrite 4xx/5xx relay errors to a fixed status code for this customer. The real status is still used for retries, channel auto-ban, logs and metrics.'
        )}
      />
      <FormField
        control={form.control}
        name='error_status_override.enabled'
        render={({ field }) => (
          <FormItem className='flex flex-row items-center justify-between gap-4 rounded-lg border p-4'>
            <div className='space-y-1'>
              <FormLabel className='text-base'>
                {t('Enable error status override')}
              </FormLabel>
              <FormDescription>
                {t(
                  'When enabled, matching 4xx/5xx errors are returned as the target status instead.'
                )}
              </FormDescription>
            </div>
            <FormControl>
              <Switch
                aria-label={t('Enable error status override')}
                checked={field.value}
                onCheckedChange={field.onChange}
              />
            </FormControl>
          </FormItem>
        )}
      />
      {enabled && (
        <div className='space-y-4'>
          <FormField
            control={form.control}
            name='error_status_override.status_code'
            render={({ field }) => (
              <FormItem>
                <FormLabel>{t('Target status code')}</FormLabel>
                <FormControl>
                  <Input
                    type='number'
                    min={400}
                    max={599}
                    aria-label={t('Target status code')}
                    {...field}
                    value={field.value ?? ''}
                    onChange={(event) => {
                      const value = Number.parseInt(event.target.value, 10)
                      field.onChange(Number.isInteger(value) ? value : '')
                    }}
                    onBlur={() => {
                      if (
                        typeof field.value !== 'number' ||
                        field.value < 400 ||
                        field.value > 599
                      ) {
                        field.onChange(400)
                      }
                    }}
                  />
                </FormControl>
                <FormDescription>
                  {t(
                    'The status returned to the customer (400–599). Defaults to 400.'
                  )}
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name='error_status_override.preserve'
            render={({ field }) => (
              <FormItem>
                <FormLabel>{t('Preserved status codes')}</FormLabel>
                <FormControl>
                  <Input
                    aria-label={t('Preserved status codes')}
                    placeholder='401, 402, 403, 429'
                    {...field}
                  />
                </FormControl>
                <FormDescription>
                  {t(
                    'Comma-separated status codes that are never rewritten, e.g. 401, 402, 403, 429.'
                  )}
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name='error_status_override.model_prefixes'
            render={({ field }) => (
              <FormItem>
                <FormLabel>{t('Model prefixes')}</FormLabel>
                <FormControl>
                  <Textarea
                    rows={3}
                    aria-label={t('Model prefixes')}
                    placeholder={'claude-\ngpt-'}
                    className='font-mono text-xs'
                    {...field}
                  />
                </FormControl>
                <FormDescription>
                  {t(
                    'Leave empty to apply to all models. Case-insensitive prefixes, one per line (e.g. claude-).'
                  )}
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />
          <p className='text-muted-foreground text-sm'>
            {targetStatusCode >= 400 && targetStatusCode <= 599
              ? t('Matching errors will be returned as HTTP {{status}}.', {
                  status: targetStatusCode,
                })
              : null}
          </p>
        </div>
      )}
    </SideDrawerSection>
  )
}
