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
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

import type { ClientDisconnectRule } from '../types'

type ClientDisconnectListFieldProps<Row> = {
  label: string
  description: string
  value: Row[]
  onChange: (next: Row[]) => void
  newRow: Row
  addLabel: string
  removeLabel: string
  emptyLabel: string
  renderInputs: (row: Row, index: number, descriptionId: string) => ReactNode
}

function ClientDisconnectListField<Row>(
  props: ClientDisconnectListFieldProps<Row>
) {
  const labelId = useId()
  const descriptionId = useId()

  return (
    <div className='space-y-2' role='group' aria-labelledby={labelId}>
      <div className='space-y-0.5'>
        <Label id={labelId} className='text-sm font-medium'>
          {props.label}
        </Label>
        <p id={descriptionId} className='text-muted-foreground text-xs'>
          {props.description}
        </p>
      </div>
      {props.value.length === 0 ? (
        <p className='text-muted-foreground text-xs'>{props.emptyLabel}</p>
      ) : (
        <div className='space-y-2'>
          {props.value.map((row, index) => (
            // Values may be empty or duplicated while editing this ordered list.
            // eslint-disable-next-line react/no-array-index-key
            <div key={index} className='flex items-start gap-2'>
              {props.renderInputs(row, index, descriptionId)}
              <Button
                type='button'
                variant='ghost'
                size='icon'
                className='h-9 w-9 shrink-0'
                onClick={() =>
                  props.onChange(props.value.filter((_, i) => i !== index))
                }
                aria-label={props.removeLabel}
              >
                <Trash2 className='h-4 w-4' aria-hidden='true' />
              </Button>
            </div>
          ))}
        </div>
      )}
      <Button
        type='button'
        variant='outline'
        size='sm'
        onClick={() => props.onChange([...props.value, props.newRow])}
      >
        <Plus className='mr-1 h-3 w-3' aria-hidden='true' />
        {props.addLabel}
      </Button>
    </div>
  )
}

type ClientDisconnectRulesFieldProps = {
  label: string
  description: string
  value: ClientDisconnectRule[]
  onChange: (next: ClientDisconnectRule[]) => void
}

export function ClientDisconnectRulesField(
  props: ClientDisconnectRulesFieldProps
) {
  const { t } = useTranslation()
  const [rows, setRows] = useState<ClientDisconnectRule[]>(() => [
    ...props.value,
  ])
  // Tracks the serialized rules we last emitted so an external value change
  // (save/reset) resyncs the rows, while echoes of our own onChange do not.
  const lastEmittedRef = useRef(JSON.stringify(props.value))

  useEffect(() => {
    const incoming = JSON.stringify(props.value)
    if (incoming === lastEmittedRef.current) return
    lastEmittedRef.current = incoming
    setRows([...props.value])
  }, [props.value])

  const commit = (next: ClientDisconnectRule[]) => {
    setRows(next)
    const rules = next.map((row) => ({
      token_name: row.token_name.trim(),
      model: row.model.trim(),
    }))
    lastEmittedRef.current = JSON.stringify(rules)
    props.onChange(rules)
  }

  const updateRow = (index: number, patch: Partial<ClientDisconnectRule>) => {
    commit(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  return (
    <ClientDisconnectListField
      label={props.label}
      description={props.description}
      value={rows}
      onChange={commit}
      newRow={{ token_name: '', model: '' }}
      addLabel={t('Add Rule')}
      removeLabel={t('Delete')}
      emptyLabel={t('No rules yet')}
      renderInputs={(row, index, descriptionId) => (
        <>
          <Input
            className='min-w-0 flex-1'
            placeholder={t('API Key name (token name)')}
            aria-label={t('API Key name (token name)')}
            aria-describedby={descriptionId}
            value={row.token_name}
            onChange={(event) =>
              updateRow(index, { token_name: event.target.value })
            }
          />
          <Input
            className='min-w-0 flex-1'
            placeholder={t('Model name or prefix (blank or * for all models)')}
            aria-label={t('Model name or prefix (blank or * for all models)')}
            aria-describedby={descriptionId}
            value={row.model}
            onChange={(event) =>
              updateRow(index, { model: event.target.value })
            }
          />
        </>
      )}
    />
  )
}

type ClientDisconnectCustomerIdsFieldProps = {
  label: string
  description: string
  value: string[]
  onChange: (next: string[]) => void
}

export function ClientDisconnectCustomerIdsField(
  props: ClientDisconnectCustomerIdsFieldProps
) {
  const { t } = useTranslation()

  return (
    <ClientDisconnectListField
      label={props.label}
      description={props.description}
      value={props.value}
      onChange={props.onChange}
      newRow=''
      addLabel={t('Add Customer ID')}
      removeLabel={t('Remove Customer ID')}
      emptyLabel={t('No customer IDs yet')}
      renderInputs={(row, index, descriptionId) => (
        <Input
          className='min-w-0 flex-1'
          placeholder={t('Customer ID')}
          aria-label={t('Customer ID')}
          aria-describedby={descriptionId}
          value={row}
          spellCheck={false}
          autoCapitalize='none'
          onChange={(event) =>
            props.onChange(
              props.value.map((id, i) =>
                i === index ? event.target.value : id
              )
            )
          }
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.preventDefault()
          }}
        />
      )}
    />
  )
}
