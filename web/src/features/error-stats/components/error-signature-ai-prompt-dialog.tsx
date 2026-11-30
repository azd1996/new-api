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
import { RotateCcw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'

import { getErrorSignatureAIPrompt, updateErrorSignatureAIPrompt } from '../api'

interface ErrorSignatureAIPromptDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ErrorSignatureAIPromptDialog(
  props: ErrorSignatureAIPromptDialogProps
) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState('')

  const promptQuery = useQuery({
    queryKey: ['error-signature-ai-prompt'],
    queryFn: getErrorSignatureAIPrompt,
    enabled: props.open,
  })

  const prompt = promptQuery.data?.data?.prompt ?? ''
  const defaultPrompt = promptQuery.data?.data?.default_prompt ?? ''

  useEffect(() => {
    if (props.open) setDraft(prompt)
  }, [props.open, prompt])

  const saveMutation = useMutation({
    mutationFn: updateErrorSignatureAIPrompt,
    onSuccess: (res) => {
      if (res.success) {
        toast.success(t('Prompt saved'))
        void queryClient.invalidateQueries({
          queryKey: ['error-signature-ai-prompt'],
        })
        props.onOpenChange(false)
        return
      }
      toast.error(res.message || t('Failed to save prompt'))
    },
    onError: (error: Error) => {
      toast.error(error.message || t('Failed to save prompt'))
    },
  })

  const handleSave = () => {
    saveMutation.mutate(draft.trim())
  }

  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t('AI prompt')}
      description={t(
        'This guidance is sent to the AI assistant before the error samples and existing rule names, which are appended automatically. The response must remain the JSON rule object.'
      )}
      contentClassName='sm:max-w-3xl'
      footer={
        <>
          <Button
            type='button'
            variant='outline'
            size='sm'
            onClick={() => setDraft(defaultPrompt)}
            disabled={promptQuery.isLoading || !defaultPrompt}
          >
            <RotateCcw className='size-3.5' aria-hidden='true' />
            {t('Reset to default')}
          </Button>
          <Button
            type='button'
            variant='outline'
            size='sm'
            onClick={() => props.onOpenChange(false)}
          >
            {t('Cancel')}
          </Button>
          <Button
            type='button'
            size='sm'
            onClick={handleSave}
            disabled={
              promptQuery.isLoading ||
              saveMutation.isPending ||
              draft.trim() === '' ||
              draft === prompt
            }
          >
            {saveMutation.isPending ? t('Saving...') : t('Save')}
          </Button>
        </>
      }
    >
      <div className='space-y-2'>
        <div className='bg-muted/50 rounded-md border p-2 text-xs'>
          <p className='text-muted-foreground'>
            {`${t('Template example')}: ${t(
              'pattern `(No available capacity for model )\\S+( right now)` + signature `${1}*${2}` normalizes to `No available capacity for model * right now`.'
            )}`}
          </p>
        </div>
        {promptQuery.isLoading ? (
          <div className='text-muted-foreground py-10 text-center text-sm'>
            {t('Loading...')}
          </div>
        ) : (
          <Textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={18}
            className='font-mono text-xs'
            aria-label={t('AI prompt')}
            spellCheck={false}
          />
        )}
        <p className='text-muted-foreground text-xs'>
          {t('Characters')}: {draft.length}
        </p>
      </div>
    </Dialog>
  )
}
