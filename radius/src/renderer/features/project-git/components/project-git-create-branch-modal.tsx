import * as React from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

import { getProjectGitCreateBranchError, sanitizeProjectGitBranchInput } from '../lib/branch-validation'

interface ProjectGitCreateBranchModalProps {
  branchNames: string[]
  classPrefix: string
  error: string | null
  isCreating: boolean
  value: string
  onChange: (value: string) => void
  onClose: () => void
  onSubmit: () => void
}

export function ProjectGitCreateBranchModal({
  branchNames,
  classPrefix,
  error,
  isCreating,
  value,
  onChange,
  onClose,
  onSubmit,
}: ProjectGitCreateBranchModalProps) {
  const inputRef = React.useRef<HTMLInputElement | null>(null)
  const validationError = getProjectGitCreateBranchError(value, branchNames)
  const canSubmit = value.trim().length > 0 && !validationError && !isCreating
  const visibleError = validationError ?? error

  React.useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // An input method owns Esc while text is being composed (Esc cancels
      // the composition), so it must not close the dialog.
      if (event.isComposing) return
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const modal = (
    <div className={`${classPrefix}-modal-backdrop`} role="presentation">
      <div className={`${classPrefix}-modal`} role="dialog" aria-modal="true" aria-labelledby={`${classPrefix}-modal-title`}>
        <div className={`${classPrefix}-modal-header`}>
          <h2 id={`${classPrefix}-modal-title`}>Create and checkout branch</h2>
          <button type="button" className={`${classPrefix}-modal-close`} onClick={onClose} aria-label="Close">
            <X size={16} strokeWidth={1.8} />
          </button>
        </div>
        <label className={`${classPrefix}-modal-label`} htmlFor={`${classPrefix}-branch-name`}>
          Branch name
        </label>
        <input
          id={`${classPrefix}-branch-name`}
          ref={inputRef}
          className={`${classPrefix}-modal-input`}
          value={value}
          onChange={(event) => onChange(sanitizeProjectGitBranchInput(event.target.value))}
          onKeyDown={(event) => {
            // Return commits the input method's composition, not the branch name.
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter' && canSubmit) {
              event.preventDefault()
              onSubmit()
            }
          }}
          placeholder="radius/branch-name"
          spellCheck={false}
        />
        {visibleError ? <div className={`${classPrefix}-modal-error`}>{visibleError}</div> : null}
        <div className={`${classPrefix}-modal-actions`}>
          <button type="button" className={`${classPrefix}-modal-secondary`} onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className={`${classPrefix}-modal-primary`}
            disabled={!canSubmit}
            onClick={onSubmit}
          >
            {isCreating ? 'Creating...' : 'Create and checkout'}
          </button>
        </div>
      </div>
    </div>
  )

  if (typeof document === 'undefined') return modal

  return createPortal(modal, document.body)
}
