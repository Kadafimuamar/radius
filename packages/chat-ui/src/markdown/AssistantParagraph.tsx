import * as React from 'react'

export const ASSISTANT_TEXT_CLASS = 'text-sm leading-relaxed text-neutral-900 dark:text-neutral-100'

export function AssistantParagraph(props: React.ComponentPropsWithoutRef<'p'>) {
  return <p className="not-first:mt-2.5" {...props} />
}
