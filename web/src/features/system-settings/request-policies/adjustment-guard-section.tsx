/*
Copyright (C) 2026 QuantumNous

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
import { zodResolver } from '@hookform/resolvers/zod'
import { useEffect } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import * as z from 'zod'

import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { handleServerError } from '@/lib/handle-server-error'

import { SettingsPageFormActions } from '../components/settings-page-context'
import { SettingsSection } from '../components/settings-section'
import {
  SettingsControlChildren,
  SettingsControlGroup,
  SettingsForm,
  SettingsSwitchContent,
  SettingsSwitchItem,
} from '../components/settings-form-layout'
import { safeNumberFieldProps } from '../utils/numeric-field'
import type { RequestPolicySettings } from './defaults'
import { useSavePolicy } from './use-save-policy'

const createAdjustmentGuardSchema = (
  t: (key: string) => string
) =>
  z.object({
    enabled: z.boolean(),
    graceSeconds: z
      .number()
      .int(t('Enter a non-negative integer'))
      .min(0, t('Enter a non-negative integer')),
  })

type AdjustmentGuardFormValues = z.infer<ReturnType<typeof createAdjustmentGuardSchema>>

type AdjustmentGuardSectionProps = {
  defaultValues: RequestPolicySettings
}

export function AdjustmentGuardSection({
  defaultValues,
}: AdjustmentGuardSectionProps) {
  const { t } = useTranslation()
  const updateOption = useSavePolicy()
  // Keep the RHF field names flat: dotted names are interpreted as nested
  // paths by react-hook-form and would silently desync from the form values.
  const form = useForm<AdjustmentGuardFormValues>({
    resolver: zodResolver(createAdjustmentGuardSchema(t)),
    defaultValues: {
      enabled: defaultValues['adjustment_guard_setting.enabled'],
      graceSeconds: defaultValues['adjustment_guard_setting.grace_seconds'],
    },
  })

  useEffect(() => {
    form.reset({
      enabled: defaultValues['adjustment_guard_setting.enabled'],
      graceSeconds: defaultValues['adjustment_guard_setting.grace_seconds'],
    })
  }, [defaultValues, form])

  const onSubmit = (values: AdjustmentGuardFormValues) => {
    const updates: Record<string, string> = {}
    if (values.enabled !== defaultValues['adjustment_guard_setting.enabled']) {
      updates['adjustment_guard_setting.enabled'] = String(values.enabled)
    }
    if (
      values.graceSeconds !==
      defaultValues['adjustment_guard_setting.grace_seconds']
    ) {
      updates['adjustment_guard_setting.grace_seconds'] = String(
        values.graceSeconds
      )
    }
    if (Object.keys(updates).length === 0) {
      toast.info(t('No changes to save'))
      return
    }
    updateOption.mutateAsync(updates).catch(handleServerError)
  }

  return (
    <SettingsSection title={t('Adjustment guard')}>
      <div className='text-muted-foreground space-y-1 text-sm'>
        <p>
          {t(
            'When an upstream 400 occurs shortly after a customer request adjustment changed, retry the same channel once without the newly changed rules.'
          )}
        </p>
        <p>
          {t(
            'The retry is one-shot and only fires when the new rule actually rewrote the request body. Every trigger and outcome is exported to Prometheus.'
          )}
        </p>
      </div>
      <Form {...form}>
        <SettingsForm onSubmit={form.handleSubmit(onSubmit)}>
          <SettingsPageFormActions
            onSave={form.handleSubmit(onSubmit)}
            isSaving={form.formState.isSubmitting}
          />
          <SettingsControlGroup>
            <FormField
              control={form.control}
              name='enabled'
              render={({ field }) => (
                <SettingsSwitchItem>
                  <SettingsSwitchContent>
                    <FormLabel>{t('Enable adjustment guard')}</FormLabel>
                    <FormDescription>
                      {t(
                        'Applies only to customer-level Claude cache optimizations.'
                      )}
                    </FormDescription>
                  </SettingsSwitchContent>
                  <FormControl>
                    <Switch
                      checked={field.value}
                      onCheckedChange={field.onChange}
                    />
                  </FormControl>
                </SettingsSwitchItem>
              )}
            />
            <SettingsControlChildren>
              <FormField
                control={form.control}
                name='graceSeconds'
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('Grace period (seconds)')}</FormLabel>
                    <FormControl>
                      <Input
                        type='number'
                        min={0}
                        step={1}
                        disabled={!form.watch('enabled')}
                        {...safeNumberFieldProps(field)}
                      />
                    </FormControl>
                    <FormDescription>
                      {t(
                        'A 400 is retried only within this window after a rule changes. Default: 86400 (1 day).'
                      )}
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </SettingsControlChildren>
          </SettingsControlGroup>
        </SettingsForm>
      </Form>
    </SettingsSection>
  )
}
