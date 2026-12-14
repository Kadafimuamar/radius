// @vitest-environment jsdom

import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { TaskToolPresentation } from '../Task/Presentation'
import { TerminalToolPresentation } from '../Terminal/Presentation'
import { TodosToolPresentation } from '../Todos/Presentation'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true

describe('tool card toggles', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  function render(element: React.ReactElement) {
    act(() => {
      root.render(element)
    })
  }

  function getButton(name: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll('button')).find(
      (candidate) => (candidate.getAttribute('aria-label') ?? candidate.textContent?.trim()) === name,
    )
    if (!button) throw new Error(`No button named "${name}"`)
    return button
  }

  function click(element: HTMLElement) {
    act(() => {
      element.click()
    })
  }

  it('lets a Task card be expanded without hovering it first', () => {
    render(
      <TaskToolPresentation
        description="Survey the repo"
        active={false}
        wasCancelled={false}
        activityText="Done"
        contentHistory={[{ type: 'text', content: 'Found three packages.' }]}
      />,
    )

    const toggle = getButton('Expand task')
    expect(toggle.type).toBe('button')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    toggle.focus()
    expect(document.activeElement).toBe(toggle)

    click(toggle)
    expect(getButton('Collapse task').getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('Found three packages.')

    click(getButton('Collapse task'))
    expect(getButton('Expand task').getAttribute('aria-expanded')).toBe('false')
    expect(container.textContent).not.toContain('Found three packages.')
  })

  it('exposes the Terminal output and line toggles as buttons', () => {
    const output = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n')
    render(
      <TerminalToolPresentation
        active={false}
        wasCancelled={false}
        hasError={false}
        command="ls"
        output={output}
      />,
    )

    const header = container.querySelector('button')!
    expect(header.textContent).toBe('Ranls')
    expect(header.getAttribute('aria-expanded')).toBe('false')
    click(header)
    expect(header.getAttribute('aria-expanded')).toBe('true')

    expect(container.textContent).not.toContain('line 5')
    click(getButton('+5 lines'))
    expect(container.textContent).toContain('line 5')

    const outputToggle = getButton('Collapse output')
    expect(outputToggle.getAttribute('aria-expanded')).toBe('true')
    // The "+N lines" button is gone now, so focus should land on the toggle.
    expect(document.activeElement).toBe(outputToggle)
    click(outputToggle)
    expect(getButton('Expand output').getAttribute('aria-expanded')).toBe('false')
    expect(container.textContent).not.toContain('line 5')
  })

  it('exposes the Todos header row as a toggle button', () => {
    render(
      <TodosToolPresentation
        active={false}
        globalIsStreaming={false}
        todos={[
          { id: '1', content: 'Write the fix', status: 'in_progress' },
          { id: '2', content: 'Add a test', status: 'pending' },
        ]}
      />,
    )

    const toggle = getButton('2 todos · Write the fix')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.textContent).not.toContain('Add a test')

    click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('Add a test')
  })
})
