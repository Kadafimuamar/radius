import { TranscriptMotion } from './TranscriptMotion'
import * as React from 'react'
import { useState, useEffect, useRef, useMemo } from 'react'
import { AnimatePresence } from 'framer-motion'
import { AtSign, Camera, Sparkles, X, Globe } from 'lucide-react'

const TabMention = () => (
  <span className="inline-flex items-center gap-1 rounded-md bg-(--chat-browser-accent-soft) px-1.5 py-0.5 text-sm text-(--chat-message-text)">
    <span className="flex h-3 w-3 items-center justify-center shrink-0 text-(--chat-message-text)">
      <Globe className="h-3 w-3" />
    </span>
    <span>Tab</span>
  </span>
)

const SkillMention = () => (
  <span className="inline-flex items-center rounded-md bg-[#F2E7CD] dark:bg-[#493D2D] px-1.5 py-0.5 text-sm text-neutral-900 dark:text-neutral-100">
    <span>/visual-debug</span>
  </span>
)

type ToolType = 'screenshot' | 'context' | 'skills'

interface CardData {
  id: number
  icon: React.ElementType
  iconClassName?: string
  header: string
  question: React.ReactNode
  title: string
  subtitle: string
  toolType: ToolType
}

const cards: CardData[] = [
  {
    id: 0,
    icon: AtSign,
    iconClassName: 'size-4',
    header: 'Add context',
    question: (
      <span className="block -mt-1">
        <span className="inline-flex items-baseline gap-1 flex-nowrap">
          <TabMention />
          <span className="relative -top-px">Summarize</span>
        </span>
        <br />
        <span>this page</span>
      </span>
    ),
    title: 'Add tabs as context',
    subtitle: 'Type @ to mention open browser tabs',
    toolType: 'context',
  },
  {
    id: 1,
    icon: Sparkles,
    iconClassName: 'size-[17px]',
    header: 'Run a skill',
    question: (
      <span className="block -mt-1">
        <span className="inline-flex items-baseline gap-1 flex-nowrap">
          <SkillMention />
          <span className="relative -top-px">on</span>
        </span>
        <br />
        <span>this layout</span>
      </span>
    ),
    title: 'Run skills with /',
    subtitle: 'Specialized commands for common tasks',
    toolType: 'skills',
  },
  {
    id: 2,
    icon: Camera,
    iconClassName: 'size-5',
    header: 'Capture',
    question: "What's wrong with the visual hierarchy?",
    title: 'Ask about something you see',
    subtitle: 'Click the camera to add a screen capture',
    toolType: 'screenshot',
  },
]

const DURATION = 6000

interface ChatEmptyStateProps {
  onRequestScreenshotSelector?: () => void
  onRequestElementSelector?: () => void
  // Retained for backward compatibility with existing callers.
  // The empty state no longer surfaces a console-specific card.
  onRequestConsoleLogs?: () => void
}

export function ChatEmptyState({
  onRequestScreenshotSelector,
  onRequestElementSelector,
}: ChatEmptyStateProps) {
  const [activeIndex, setActiveIndex] = useState(0)
  const [isDismissed, setIsDismissed] = useState(() => {
    if (typeof window !== 'undefined') {
      return sessionStorage.getItem('chat-empty-state-dismissed') === 'true'
    }
    return false
  })
  const [isHovered, setIsHovered] = useState(false)

  const visibleCards = useMemo(
    () =>
      onRequestScreenshotSelector
        ? cards
        : cards.filter((card) => card.toolType !== 'screenshot'),
    [onRequestScreenshotSelector],
  )

  const handleDismiss = () => {
    setIsDismissed(true)
    if (typeof window !== 'undefined') {
      sessionStorage.setItem('chat-empty-state-dismissed', 'true')
    }
  }
  const startTimeRef = useRef<number | null>(null)
  const elapsedBeforePauseRef = useRef<number>(0)
  const animationFrameRef = useRef<number | null>(null)

  useEffect(() => {
    setActiveIndex((idx) => (idx < visibleCards.length ? idx : 0))
  }, [visibleCards.length])

  useEffect(() => {
    if (isDismissed) return

    if (isHovered) {
      if (startTimeRef.current !== null) {
        elapsedBeforePauseRef.current = Date.now() - startTimeRef.current
      }
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current)
        animationFrameRef.current = null
      }
      return
    }

    startTimeRef.current = Date.now() - elapsedBeforePauseRef.current

    const updateProgress = () => {
      const now = Date.now()
      const elapsed = now - (startTimeRef.current || now)

      if (elapsed >= DURATION) {
        setActiveIndex((idx) => (idx + 1) % visibleCards.length)
        startTimeRef.current = now
        elapsedBeforePauseRef.current = 0
      }
      animationFrameRef.current = requestAnimationFrame(updateProgress)
    }

    animationFrameRef.current = requestAnimationFrame(updateProgress)

    return () => {
      if (animationFrameRef.current !== null) {
        cancelAnimationFrame(animationFrameRef.current)
        animationFrameRef.current = null
      }
    }
  }, [activeIndex, isDismissed, isHovered, visibleCards.length])

  const handleCardClick = () => {
    const toolType = visibleCards[activeIndex].toolType

    switch (toolType) {
      case 'screenshot':
        onRequestScreenshotSelector?.()
        break
      case 'context':
        onRequestElementSelector?.()
        break
      case 'skills':
        // Visual demo only — slash skills are invoked by typing `/` in the
        // chat input.
        break
    }
  }

  if (isDismissed) {
    return null
  }

  if (visibleCards.length === 0) {
    return null
  }

  const currentCard = visibleCards[activeIndex]
  const CurrentIcon = currentCard.icon

  return (
    <div className="relative h-full w-full overflow-hidden flex flex-col items-center justify-center select-none px-4">
      <div className="flex flex-col items-center gap-5">
        <div className="relative">
          <button
            onClick={handleDismiss}
            className="absolute -top-5 -right-4 size-4 text-(--theme-fg-disabled) hover:text-(--theme-fg-secondary) transition-colors cursor-pointer pointer-events-auto z-10"
            aria-label="Dismiss"
          >
            <X className="size-4" strokeWidth={2} />
          </button>

          <AnimatePresence mode="wait">
            <TranscriptMotion
              key={currentCard.id}
              initial={{ opacity: 0, scale: 0.95, rotate: -6 }}
              animate={{
                opacity: 1,
                scale: isHovered ? 1.05 : 1,
                rotate: isHovered ? 0 : -4,
              }}
              exit={{ opacity: 0, scale: 0.95, rotate: -2 }}
              transition={{ duration: 0.25 }}
              onMouseEnter={() => setIsHovered(true)}
              onMouseLeave={() => setIsHovered(false)}
              onClick={handleCardClick}
              className="w-[180px] cursor-pointer overflow-hidden rounded-2xl border border-(--theme-border-subtle) bg-(--chat-empty-card-bg,var(--chat-surface-elevated)) shadow-(--chat-empty-card-shadow,var(--chat-surface-shadow)) pointer-events-auto"
            >
              <div className="flex items-center gap-2 bg-(--chat-surface-muted) px-3 py-2.5">
                <CurrentIcon
                  className={`${currentCard.iconClassName ?? 'size-5'} text-(--chat-message-text)`}
                  strokeWidth={2}
                />
                <span className="text-sm font-medium text-(--chat-message-text)">
                  {currentCard.header}
                </span>
              </div>

              <div className="h-[56px] px-3 py-2.5 text-sm leading-tight text-(--theme-fg-muted)">
                {currentCard.question}
              </div>
            </TranscriptMotion>
          </AnimatePresence>
        </div>

        <div className="h-12 flex items-start justify-center pointer-events-none">
          <AnimatePresence mode="wait">
            <TranscriptMotion
              key={`text-${currentCard.id}`}
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -5 }}
              transition={{ duration: 0.2 }}
              className="flex flex-col items-center text-center gap-1"
            >
              <span className="text-sm font-medium text-(--theme-fg-secondary)">
                {currentCard.title}
              </span>
              <span className="max-w-[240px] text-xs text-(--chat-tab-pill-inactive-text)">
                {currentCard.subtitle}
              </span>
            </TranscriptMotion>
          </AnimatePresence>
        </div>

        <div className="flex items-center gap-2 pointer-events-none">
          {visibleCards.map((card, index) => (
            <div
              key={card.id}
              className={`size-1 rounded-full transition-colors duration-300 ${
                index === activeIndex
                  ? 'bg-(--chat-browser-accent)'
                  : 'bg-(--chat-surface-muted)'
              }`}
            />
          ))}
        </div>
      </div>
    </div>
  )
}

export default ChatEmptyState
