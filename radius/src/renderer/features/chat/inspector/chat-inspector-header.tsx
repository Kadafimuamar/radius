import * as React from 'react'
import { projectFolderIconDataUri } from '@inspector/brand-icons/project-folder'
import { projectLabelForRootPath } from '@shared/workspaces/project-record'
import './chat-inspector.css'

export function ChatInspectorHeader(props: {
  chatTitle?: string
  workspacePath?: string
  button?: React.Ref<HTMLButtonElement>
  panelId?: string
  expanded?: boolean
  onToggle: () => void
}) {
  const { workspacePath } = props
  const chatTitle = props.chatTitle?.trim() || 'New Chat'
  const folderName = workspacePath ? projectLabelForRootPath(workspacePath) : null
  const headerTitle = folderName ? `${folderName} / ${chatTitle}` : chatTitle

  return (
    <header className="chat-inspector-header">
      <div className="chat-inspector-title" title={headerTitle}>
        {folderName ? <img src={projectFolderIconDataUri()} width={18} height={18} alt="" draggable={false} /> : null}
        <span className="chat-inspector-title-text">
          {folderName ? <>
            <span className="chat-inspector-title-folder">{folderName}</span>
            <span className="chat-inspector-title-slash">{' / '}</span>
          </> : null}
          <span className="chat-inspector-title-chat">{chatTitle}</span>
        </span>
      </div>
      <div className="chat-inspector-actions">
        <button
          ref={props.button}
          type="button"
          className="chat-inspector-toggle"
          aria-label="Chat details"
          aria-expanded={props.expanded ?? false}
          aria-controls={props.panelId}
          title="Summary"
          onClick={props.onToggle}
        >
          {/* Codex desktop 26.1201.41126, Summary toolbar asset list-circle-light-16 in webview.asar. */}
          <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.8875 8.8125c1.4 0 2.525 1.1375 2.525 2.525 0 1.4-1.125 2.525-2.525 2.525-1.3875 0-2.525-1.125-2.525-2.525 0-1.3875 1.1375-2.525 2.525-2.525zM3.8875 9.8625c-0.8125 0-1.475 0.6625-1.475 1.475 0 0.825 0.6625 1.475 1.475 1.475 0.8125 0 1.475-0.65 1.475-1.475 0-0.8125-0.6625-1.475-1.475-1.475z" fillRule="evenodd" clipRule="evenodd" fill="currentColor" />
            <path d="M14 10.8125c0.2875 0 0.525 0.2375 0.525 0.525 0 0.3-0.2375 0.525-0.525 0.525h-5.3375c-0.2875 0-0.525-0.225-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h5.3375z" fill="currentColor" />
            <path d="M3.8875 2.1375c1.4 0 2.525 1.1375 2.525 2.525 0 1.4-1.125 2.525-2.525 2.525-1.3875 0-2.525-1.125-2.525-2.525 0-1.3875 1.1375-2.525 2.525-2.525zM3.8875 3.1875c-0.8125 0-1.475 0.6625-1.475 1.475 0 0.8125 0.6625 1.475 1.475 1.475 0.8125 0 1.475-0.6625 1.475-1.475 0-0.8125-0.6625-1.475-1.475-1.475z" fillRule="evenodd" clipRule="evenodd" fill="currentColor" />
            <path d="M14 4.1375c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-5.3375c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h5.3375z" fill="currentColor" />
          </svg>
        </button>
      </div>
    </header>
  )
}
