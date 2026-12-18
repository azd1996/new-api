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
import { zodResolver } from '@hookform/resolvers/zod'
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useFieldArray, useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  SideDrawerSection,
  SideDrawerSectionHeader,
  sideDrawerContentClassName,
  sideDrawerFooterClassName,
  sideDrawerFormClassName,
  sideDrawerHeaderClassName,
} from '@/components/drawer-layout'
import { Button } from '@/components/ui/button'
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
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { handleServerError } from '@/lib/handle-server-error'
import { createServerError } from '@/lib/server-error-message'

import { CHANNEL_TYPE_OPTIONS } from '@/features/channels/constants'
import { createCustomer, getCustomer, updateCustomer } from '../api'
import { ERROR_MESSAGES, SUCCESS_MESSAGES } from '../constants'
import {
  CUSTOMER_FORM_DEFAULT_VALUES,
  type CustomerFormValues,
  getCustomerFormSchema,
  transformCustomerToFormDefaults,
  transformFormDataToPayload,
} from '../lib'
import type { Customer } from '../types'
import { CustomerCachePolicy } from './customer-cache-policy'
import { CustomerCachePolicyTest } from './customer-cache-policy-test'
import { CustomerErrorStatusOverride } from './customer-error-status-override'
import { CustomerSessionIdentity } from './customer-session-identity'
import { CustomerSessionRoutingPolicy } from './customer-session-routing-policy'
import { useCustomers } from './customers-provider'

type CustomersMutateDrawerProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentRow?: Customer
}

export function CustomersMutateDrawer(props: CustomersMutateDrawerProps) {
  const { t } = useTranslation()
  const isUpdate = !!props.currentRow
  const { triggerRefresh } = useCustomers()
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isLoading, setIsLoading] = useState(isUpdate)
  const [loadFailed, setLoadFailed] = useState(false)
  const [rectificationConfirmOpen, setRectificationConfirmOpen] =
    useState(false)

  const form = useForm<CustomerFormValues>({
    resolver: zodResolver(getCustomerFormSchema(t)),
    defaultValues: CUSTOMER_FORM_DEFAULT_VALUES,
  })

  const prefixDiscounts = useFieldArray({
    control: form.control,
    name: 'prefix_discounts',
  })
  const responseHeaderRules = useFieldArray({
    control: form.control,
    name: 'upstream_response_header_rules',
  })

  useEffect(() => {
    let active = true
    if (props.open && isUpdate && props.currentRow) {
      setIsLoading(true)
      setLoadFailed(false)
      void getCustomer(props.currentRow.id)
        .then((result) => {
          if (!active) return
          if (!result.success || !result.data) throw createServerError(result)
          form.reset(transformCustomerToFormDefaults(result.data))
        })
        .catch((error: unknown) => {
          if (!active) return
          setLoadFailed(true)
          handleServerError(error)
        })
        .finally(() => {
          if (active) setIsLoading(false)
        })
    } else if (props.open && !isUpdate) {
      setIsLoading(false)
      setLoadFailed(false)
      form.reset(CUSTOMER_FORM_DEFAULT_VALUES)
    }
    return () => {
      active = false
    }
  }, [props.open, isUpdate, props.currentRow, form])

  const onSubmit = async (data: CustomerFormValues) => {
    if (isLoading || loadFailed) return
    setIsSubmitting(true)
    try {
      const payload = transformFormDataToPayload(
        data,
        form.getFieldState('upstream_response_header_rules').isDirty
      )
      const result =
        isUpdate && props.currentRow
          ? await updateCustomer({ ...payload, id: props.currentRow.id })
          : await createCustomer(payload)

      if (result.success) {
        toast.success(
          t(
            isUpdate
              ? SUCCESS_MESSAGES.CUSTOMER_UPDATED
              : SUCCESS_MESSAGES.CUSTOMER_CREATED
          )
        )
        props.onOpenChange(false)
        triggerRefresh()
      } else {
        toast.error(
          result.message ||
            t(
              isUpdate
                ? ERROR_MESSAGES.UPDATE_FAILED
                : ERROR_MESSAGES.CREATE_FAILED
            )
        )
      }
    } catch (error) {
      handleServerError(error)
    } finally {
      setIsSubmitting(false)
    }
  }
  return (
    <Sheet
      open={props.open}
      onOpenChange={(v) => {
        props.onOpenChange(v)
        if (!v) form.reset()
      }}
    >
      <SheetContent
        className={sideDrawerContentClassName(
          isUpdate ? 'sm:max-w-[1800px]' : 'sm:max-w-[1200px]'
        )}
      >
        <SheetHeader className={sideDrawerHeaderClassName()}>
          <SheetTitle>
            {isUpdate ? t('Update Customer') : t('Add Customer')}
          </SheetTitle>
          <SheetDescription>
            {t(
              'Configure the customer name and per-model stat discounts. Discounts are multipliers (e.g. 0.8 = 80%) and only affect reporting, not actual billing.'
            )}
          </SheetDescription>
        </SheetHeader>
        <Form {...form}>
          <form
            id='customer-form'
            onSubmit={(event) => void form.handleSubmit(onSubmit)(event)}
            className={sideDrawerFormClassName()}
          >
            <fieldset
              disabled={isLoading || loadFailed || isSubmitting}
              className='contents'
            >
              <SideDrawerSection>
                <FormField
                  control={form.control}
                  name='customer_id'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('Customer ID')}</FormLabel>
                      <FormControl>
                        <Input
                          {...field}
                          placeholder={t('Enter customer ID')}
                        />
                      </FormControl>
                      <FormDescription>
                        {t('Unique identifier (the downstream api_key_id)')}
                      </FormDescription>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name='name'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('Customer Name')}</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder={t('Enter a name')} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name='reject_rectification'
                  render={({ field }) => (
                    <FormItem className='flex flex-row items-center justify-between gap-4 rounded-lg border p-4'>
                      <div className='space-y-1'>
                        <FormLabel className='text-base'>
                          {t('Accept rectification')}
                        </FormLabel>
                        <FormDescription>
                          {t(
                            'When disabled, the gateway skips param/retry overrides, request key renames, response filters and header overrides for this customer.'
                          )}
                        </FormDescription>
                      </div>
                      <FormControl>
                        <Switch
                          aria-label={t('Accept rectification')}
                          checked={!field.value}
                          onCheckedChange={(checked) => {
                            if (checked) {
                              // Enabling rectification modifies the customer's
                              // traffic, so it needs explicit confirmation.
                              setRectificationConfirmOpen(true)
                              return
                            }
                            field.onChange(true)
                          }}
                        />
                      </FormControl>
                    </FormItem>
                  )}
                />

                <FormItem>
                  <FormLabel>{t('Series Discounts')}</FormLabel>
                  <FormDescription>
                    {t(
                      'Per-series discounts by model-name prefix (e.g. claude / gpt / gemini / grok); the longest matching prefix wins.'
                    )}
                  </FormDescription>
                  <div className='space-y-2'>
                    {prefixDiscounts.fields.map((row, index) => (
                      <div key={row.id} className='flex items-start gap-2'>
                        <FormField
                          control={form.control}
                          name={`prefix_discounts.${index}.prefix`}
                          render={({ field }) => (
                            <FormItem className='flex-1'>
                              <FormControl>
                                <Input
                                  {...field}
                                  placeholder={t(
                                    'Model name prefix (e.g. claude)'
                                  )}
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                        <FormField
                          control={form.control}
                          name={`prefix_discounts.${index}.discount`}
                          render={({ field }) => (
                            <FormItem className='w-28'>
                              <FormControl>
                                <Input
                                  {...field}
                                  type='number'
                                  step={0.01}
                                  min={0}
                                  placeholder={t('Discount')}
                                  onChange={(e) =>
                                    field.onChange(
                                      Number.parseFloat(e.target.value) || 0
                                    )
                                  }
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                        <Button
                          type='button'
                          variant='ghost'
                          size='icon'
                          onClick={() => prefixDiscounts.remove(index)}
                          aria-label={t('Remove')}
                        >
                          <Trash2 className='text-destructive h-4 w-4' />
                        </Button>
                      </div>
                    ))}
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      onClick={() =>
                        prefixDiscounts.append({ prefix: '', discount: 1 })
                      }
                    >
                      <Plus className='h-4 w-4' />
                      {t('Add series discount')}
                    </Button>
                  </div>
                </FormItem>

                <FormField
                  control={form.control}
                  name='remark'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('Remark')}</FormLabel>
                      <FormControl>
                        <Input {...field} placeholder={t('Optional note')} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </SideDrawerSection>
              <SideDrawerSection>
                <SideDrawerSectionHeader
                  title={t('Record request headers')}
                  description={t(
                    'Enter one downstream request header name per line. Values are recorded in the admin-only section of usage and error logs, keyed in lowercase.'
                  )}
                />
                <FormField
                  control={form.control}
                  name='log_headers'
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>{t('Request header names')}</FormLabel>
                      <FormControl>
                        <Textarea
                          rows={4}
                          placeholder={'x-claude-code-session-id\nx-session-id'}
                          className='font-mono text-xs'
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </SideDrawerSection>
              <SideDrawerSection>
                <SideDrawerSectionHeader
                  title={t('Detect upstream response headers')}
                  description={t(
                    'Configure endpoint, channel type and response mode. Results appear in admin log details.'
                  )}
                />
                <div className='space-y-3'>
                  {responseHeaderRules.fields.map((row, index) => (
                    <div
                      key={row.id}
                      className='space-y-3 rounded-lg border p-3'
                    >
                      <div className='flex items-center justify-between gap-2'>
                        <p className='text-sm font-medium'>
                          {t('Response header rule {{number}}', {
                            number: index + 1,
                          })}
                        </p>
                        <Button
                          type='button'
                          variant='ghost'
                          size='icon'
                          aria-label={t('Remove rule')}
                          onClick={() => responseHeaderRules.remove(index)}
                        >
                          <Trash2 className='text-destructive h-4 w-4' />
                        </Button>
                      </div>
                      <div className='grid gap-3 md:grid-cols-3'>
                        <FormField
                          control={form.control}
                          name={`upstream_response_header_rules.${index}.endpoint`}
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>{t('Endpoint')}</FormLabel>
                              <Select
                                value={field.value}
                                onValueChange={field.onChange}
                                items={[
                                  {
                                    value: 'messages',
                                    label: t('Messages'),
                                  },
                                  {
                                    value: 'chat_completions',
                                    label: t('Chat Completions'),
                                  },
                                  {
                                    value: 'responses',
                                    label: t('Responses'),
                                  },
                                ]}
                              >
                                <FormControl>
                                  <SelectTrigger className='w-full'>
                                    <SelectValue />
                                  </SelectTrigger>
                                </FormControl>
                                <SelectContent>
                                  <SelectItem value='messages'>
                                    {t('Messages')}
                                  </SelectItem>
                                  <SelectItem value='chat_completions'>
                                    {t('Chat Completions')}
                                  </SelectItem>
                                  <SelectItem value='responses'>
                                    {t('Responses')}
                                  </SelectItem>
                                </SelectContent>
                              </Select>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                        <FormField
                          control={form.control}
                          name={`upstream_response_header_rules.${index}.channel_type`}
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>{t('Channel type')}</FormLabel>
                              <Select
                                value={field.value}
                                onValueChange={(value) =>
                                  field.onChange(Number(value))
                                }
                                items={CHANNEL_TYPE_OPTIONS.map((option) => ({
                                  value: option.value,
                                  label: t(option.label),
                                }))}
                              >
                                <FormControl>
                                  <SelectTrigger className='w-full'>
                                    <SelectValue />
                                  </SelectTrigger>
                                </FormControl>
                                <SelectContent>
                                  {CHANNEL_TYPE_OPTIONS.map((option) => (
                                    <SelectItem
                                      key={option.value}
                                      value={option.value}
                                    >
                                      {t(option.label)}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                        <FormField
                          control={form.control}
                          name={`upstream_response_header_rules.${index}.mode`}
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>{t('Response mode')}</FormLabel>
                              <Select
                                value={field.value}
                                onValueChange={field.onChange}
                                items={[
                                  { value: 'stream', label: t('Streaming') },
                                  {
                                    value: 'non_stream',
                                    label: t('Non-streaming'),
                                  },
                                  {
                                    value: 'both',
                                    label: t('Streaming and non-streaming'),
                                  },
                                ]}
                              >
                                <FormControl>
                                  <SelectTrigger className='w-full'>
                                    <SelectValue />
                                  </SelectTrigger>
                                </FormControl>
                                <SelectContent>
                                  <SelectItem value='stream'>
                                    {t('Streaming')}
                                  </SelectItem>
                                  <SelectItem value='non_stream'>
                                    {t('Non-streaming')}
                                  </SelectItem>
                                  <SelectItem value='both'>
                                    {t('Streaming and non-streaming')}
                                  </SelectItem>
                                </SelectContent>
                              </Select>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      </div>
                      <FormField
                        control={form.control}
                        name={`upstream_response_header_rules.${index}.headers`}
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>{t('Response header names')}</FormLabel>
                            <FormControl>
                              <Textarea
                                rows={3}
                                aria-label={t('Response header names')}
                                placeholder={'x-amzn-requestid\napim-request-id'}
                                className='font-mono text-xs'
                                {...field}
                              />
                            </FormControl>
                            <FormDescription>
                              {t('Enter one valid HTTP header name per line.')}
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </div>
                  ))}
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    onClick={() =>
                      responseHeaderRules.append({
                        endpoint: 'messages',
                        channel_type: 1,
                        mode: 'non_stream',
                        headers: '',
                      })
                    }
                  >
                    <Plus className='h-4 w-4' />
                    {t('Add rule')}
                  </Button>
                </div>
              </SideDrawerSection>
              <CustomerCachePolicyTest
                customerId={props.currentRow?.customer_id}
              />
              <CustomerCachePolicy />
              <CustomerSessionRoutingPolicy />
              <CustomerErrorStatusOverride />
              <CustomerSessionIdentity
                customerId={props.currentRow?.customer_id}
              />
            </fieldset>
          </form>
        </Form>
        <SheetFooter className={sideDrawerFooterClassName()}>
          <SheetClose render={<Button variant='outline' />}>
            {t('Close')}
          </SheetClose>
          <Button
            form='customer-form'
            type='submit'
            disabled={isSubmitting || isLoading || loadFailed}
          >
            {isSubmitting ? t('Saving...') : t('Save changes')}
          </Button>
        </SheetFooter>
        <ConfirmDialog
          open={rectificationConfirmOpen}
          onOpenChange={setRectificationConfirmOpen}
          title={t('Enable rectification?')}
          desc={t(
            'After enabling, the gateway may adjust the request and response bodies of this customer (param/retry overrides, request key renames, response filters and header overrides). Are you sure you want to enable it?'
          )}
          confirmText={t('Enable')}
          handleConfirm={() => {
            form.setValue('reject_rectification', false, { shouldDirty: true })
            setRectificationConfirmOpen(false)
          }}
        />
      </SheetContent>
    </Sheet>
  )
}
