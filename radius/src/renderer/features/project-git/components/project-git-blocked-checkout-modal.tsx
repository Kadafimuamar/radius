import * as React from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'

import type { ProjectGitChangedFile } from '@shared/project-git/contracts'
import { getProjectGitBlockedCheckoutPaths } from '../lib/blocked-checkout'
import type { ProjectGitFailure } from '../types'

interface ProjectGitBlockedCheckoutModalProps {
  branchName: string
  classPrefix: string
  error: ProjectGitFailure
  isPending?: boolean
  onClose: () => void
  onCommitAndSwitch: () => void
}

export function ProjectGitBlockedCheckoutModal({
  branchName,
  classPrefix,
  error,
  isPending = false,
  onClose,
  onCommitAndSwitch,
}: ProjectGitBlockedCheckoutModalProps) {
  const primaryButtonRef = React.useRef<HTMLButtonElement | null>(null)
  const conflictPaths = getProjectGitBlockedCheckoutPaths(error)
  const fileCount = conflictPaths.length
  const changedFileByPath = React.useMemo(() => {
    const byPath = new Map<string, ProjectGitChangedFile>()
    for (const file of error.changedFiles ?? []) {
      byPath.set(file.path, file)
    }
    return byPath
  }, [error.changedFiles])

  React.useEffect(() => {
    primaryButtonRef.current?.focus()
  }, [])

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isPending) onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [isPending, onClose])

  return createPortal(
    <div className={`${classPrefix}-modal-backdrop`} role="presentation">
      <div
        className={`${classPrefix}-modal ${classPrefix}-blocked-modal`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${classPrefix}-blocked-title`}
      >
        <div className={`${classPrefix}-modal-header`}>
          <h2 id={`${classPrefix}-blocked-title`}>Commit changes to switch branch</h2>
          <button
            type="button"
            className={`${classPrefix}-modal-close`}
            onClick={onClose}
            aria-label="Close"
            disabled={isPending}
          >
            <X size={16} strokeWidth={1.8} />
          </button>
        </div>

        <div className={`${classPrefix}-blocked-body`}>
          {fileCount > 0 ? (
            <>
              <p>Your changes to the following files would be overwritten by checkout:</p>
              <div className={`${classPrefix}-blocked-file-list`}>
                {conflictPaths.map((path) => {
                  const changedFile = changedFileByPath.get(path)
                  return (
                    <div className={`${classPrefix}-blocked-file`} key={path}>
                      <span>{path}</span>
                      {changedFile ? (
                        <span className={`${classPrefix}-blocked-file-stats`}>
                          <span className={`${classPrefix}-blocked-file-added`}>+{changedFile.additions}</span>
                          {' '}
                          <span className={`${classPrefix}-blocked-file-removed`}>-{changedFile.deletions}</span>
                        </span>
                      ) : null}
                    </div>
                  )
                })}
              </div>
              <p>Please commit your changes to continue</p>
            </>
          ) : (
            <p>
              Commit changes in this project to check out {branchName}.
            </p>
          )}
        </div>

        {error.errorType !== 'blocked-by-working-tree-changes' ? (
          <div className={`${classPrefix}-modal-error`}>{error.error}</div>
        ) : null}
        <div className={`${classPrefix}-modal-actions`}>
          <button
            type="button"
            className={`${classPrefix}-modal-secondary`}
            onClick={onClose}
            disabled={isPending}
          >
            Cancel
          </button>
          <button
            ref={primaryButtonRef}
            type="button"
            className={`${classPrefix}-modal-primary`}
            disabled={isPending}
            onClick={onCommitAndSwitch}
          >
            Commit and switch branch...
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
