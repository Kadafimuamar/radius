import * as React from 'react'
import { Check, ChevronRight, Cpu, Zap } from 'lucide-react'

import {
  type IntelligenceOption,
  type ModelOption,
  type SpeedOption,
} from '../helpers/control-options'
import type {
  RuntimeSpeedOption,
} from '@shared/agent-runtime/model-controls'

interface NewtabModelMenuProps {
  isOpen: boolean
  modelOption: ModelOption
  primaryModelOptions: readonly ModelOption[]
  otherModelOptions: readonly ModelOption[]
  fastModelOptions: readonly ModelOption[]
  intelligenceLevel: IntelligenceOption
  // The runtime catalog levels are plain strings; select handlers clamp them
  // back to the model's supported levels.
  intelligenceOptions: readonly { id: string; label: string }[]
  showIntelligence: boolean
  speed: SpeedOption
  speedOptions: readonly RuntimeSpeedOption[]
  showSpeed: boolean
  onSelectModel: (value: ModelOption) => void
  onSelectIntelligence: (value: string) => void
  onSelectSpeed: (value: SpeedOption) => void
  focusRequest?: number
  children: React.ReactNode
}

type RuntimeSubmenu = 'model' | 'speed' | null
type SubmenuSide = 'right' | 'left'

const MAIN_MENU_WIDTH = 220
const MODEL_SUBMENU_WIDTH = 220
const OTHER_MODELS_SUBMENU_WIDTH = 200
const OTHER_MODELS_SUBMENU_MAX_HEIGHT = 320
const SPEED_SUBMENU_WIDTH = 248
const SUBMENU_GAP = 4
const MENU_VERTICAL_GAP = 6
const VIEWPORT_PADDING = 8
const MIN_MENU_HEIGHT = 72
const MAIN_MENU_FALLBACK_HEIGHT = 270
const MODEL_SUBMENU_FALLBACK_HEIGHT = 112
const SPEED_SUBMENU_FALLBACK_HEIGHT = 176

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

function areStylesEqual(
  current: React.CSSProperties | null,
  next: React.CSSProperties | null,
): boolean {
  if (!current || !next) return current === next
  return current.left === next.left
    && current.top === next.top
    && current.width === next.width
    && current.maxHeight === next.maxHeight
}

function fixedPanelStyle(
  left: number,
  preferredTop: number,
  width: number,
  height: number,
  extra?: React.CSSProperties,
  maxHeightOverride?: number,
): React.CSSProperties {
  const viewportMaxHeight = window.innerHeight - (VIEWPORT_PADDING * 2)
  const maxHeight = Math.max(
    MIN_MENU_HEIGHT,
    Math.min(maxHeightOverride ?? viewportMaxHeight, viewportMaxHeight),
  )
  const visibleHeight = Math.min(height, maxHeight)

  return {
    position: 'fixed',
    left: clamp(left, VIEWPORT_PADDING, window.innerWidth - width - VIEWPORT_PADDING),
    right: 'auto',
    top: clamp(
      preferredTop,
      VIEWPORT_PADDING,
      window.innerHeight - visibleHeight - VIEWPORT_PADDING,
    ),
    width,
    maxHeight,
    overflowY: 'auto',
    '--newtab-tiered-submenu-width': `${width}px`,
    ...extra,
  } as React.CSSProperties
}

function focusFirstButton(container: HTMLElement | null): void {
  container?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}

function focusSiblingMenuItem(event: React.KeyboardEvent<HTMLDivElement>): boolean {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return false
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
  if (buttons.length === 0) return true

  const activeIndex = buttons.findIndex((button) => button === document.activeElement)
  const fallbackIndex = event.key === 'ArrowDown' ? -1 : 0
  const currentIndex = activeIndex >= 0 ? activeIndex : fallbackIndex
  const delta = event.key === 'ArrowDown' ? 1 : -1
  const nextIndex = (currentIndex + delta + buttons.length) % buttons.length
  buttons[nextIndex]?.focus()
  return true
}

export function NewtabModelMenu({
  isOpen,
  modelOption,
  primaryModelOptions,
  otherModelOptions,
  fastModelOptions,
  intelligenceLevel,
  intelligenceOptions,
  showIntelligence,
  speed,
  speedOptions,
  showSpeed,
  onSelectModel,
  onSelectIntelligence,
  onSelectSpeed,
  focusRequest = 0,
  children,
}: NewtabModelMenuProps) {
  const anchorRef = React.useRef<HTMLDivElement | null>(null)
  const mainMenuRef = React.useRef<HTMLDivElement | null>(null)
  const activeSubmenuRef = React.useRef<HTMLDivElement | null>(null)
  const nestedSubmenuRef = React.useRef<HTMLDivElement | null>(null)
  const modelMenuItemRef = React.useRef<HTMLButtonElement | null>(null)
  const speedMenuItemRef = React.useRef<HTMLButtonElement | null>(null)
  const otherModelsItemRef = React.useRef<HTMLButtonElement | null>(null)
  const [activeSubmenu, setActiveSubmenu] = React.useState<RuntimeSubmenu>(null)
  const [showOtherModels, setShowOtherModels] = React.useState(false)
  const [submenuSide, setSubmenuSide] = React.useState<SubmenuSide>('right')
  const [mainMenuStyle, setMainMenuStyle] = React.useState<React.CSSProperties | null>(null)
  const [submenuStyle, setSubmenuStyle] = React.useState<React.CSSProperties | null>(null)
  const [nestedSubmenuStyle, setNestedSubmenuStyle] = React.useState<React.CSSProperties | null>(null)

  React.useLayoutEffect(() => {
    if (!isOpen) {
      setActiveSubmenu(null)
      setShowOtherModels(false)
      return undefined
    }

    setActiveSubmenu('model')
    setShowOtherModels(false)

    return undefined
  }, [isOpen])

  const displayedPrimaryModelOptions = primaryModelOptions.length > 0 ? primaryModelOptions : [modelOption]
  const fastModelSet = React.useMemo(
    () => new Set(fastModelOptions.map((option) => option.runtimeModelId)),
    [fastModelOptions],
  )
  const modelSupportsFastMode = React.useCallback(
    (option: ModelOption) => fastModelSet.has(option.runtimeModelId),
    [fastModelSet],
  )
  const selectedModelSupportsFastMode = modelSupportsFastMode(modelOption)
  const fastSpeedEnabled = speed === 'fast' && selectedModelSupportsFastMode
  const displayedSubmenu = activeSubmenu === 'speed' && !showSpeed
    ? 'model'
    : activeSubmenu ?? (isOpen ? 'model' : null)

  const updateFloatingLayout = React.useCallback(() => {
    const anchorRect = anchorRef.current?.getBoundingClientRect()
    if (!anchorRect || !isOpen) {
      setMainMenuStyle(null)
      setSubmenuStyle(null)
      setNestedSubmenuStyle(null)
      return
    }

    const mainHeight = mainMenuRef.current?.offsetHeight ?? MAIN_MENU_FALLBACK_HEIGHT
    const nextMainMenuStyle = fixedPanelStyle(
      anchorRect.right - MAIN_MENU_WIDTH,
      anchorRect.bottom + MENU_VERTICAL_GAP,
      MAIN_MENU_WIDTH,
      mainHeight,
      { '--newtab-tiered-menu-width': `${MAIN_MENU_WIDTH}px` } as React.CSSProperties,
    )
    setMainMenuStyle((current) => (areStylesEqual(current, nextMainMenuStyle) ? current : nextMainMenuStyle))

    const mainLeft = Number(nextMainMenuStyle.left)
    const mainTop = Number(nextMainMenuStyle.top)
    const mainRect = mainMenuRef.current?.getBoundingClientRect() ?? {
      left: mainLeft,
      right: mainLeft + MAIN_MENU_WIDTH,
    }
    const activeItem = displayedSubmenu === 'speed' ? speedMenuItemRef.current : modelMenuItemRef.current
    const activeItemRect = activeItem?.getBoundingClientRect()
    const submenuWidth = displayedSubmenu === 'speed' ? SPEED_SUBMENU_WIDTH : MODEL_SUBMENU_WIDTH
    const submenuHeight = activeSubmenuRef.current?.offsetHeight
      ?? (displayedSubmenu === 'speed' ? SPEED_SUBMENU_FALLBACK_HEIGHT : MODEL_SUBMENU_FALLBACK_HEIGHT)
    const rightLeft = mainRect.right + SUBMENU_GAP
    const leftLeft = mainRect.left - submenuWidth - SUBMENU_GAP
    const rightFits = rightLeft + submenuWidth <= window.innerWidth - VIEWPORT_PADDING
    const leftFits = leftLeft >= VIEWPORT_PADDING
    const rightSpace = window.innerWidth - VIEWPORT_PADDING - rightLeft
    const leftSpace = mainRect.left - SUBMENU_GAP - VIEWPORT_PADDING
    const nextSubmenuSide: SubmenuSide = rightFits || (!leftFits && rightSpace >= leftSpace)
      ? 'right'
      : 'left'
    const nextSubmenuStyle = fixedPanelStyle(
      nextSubmenuSide === 'right' ? rightLeft : leftLeft,
      activeItemRect?.top ?? mainTop,
      submenuWidth,
      submenuHeight,
    )
    setSubmenuSide(nextSubmenuSide)
    setSubmenuStyle((current) => (areStylesEqual(current, nextSubmenuStyle) ? current : nextSubmenuStyle))

    if (!showOtherModels) {
      setNestedSubmenuStyle(null)
      return
    }

    const submenuRect = activeSubmenuRef.current?.getBoundingClientRect()
    const otherModelsRect = otherModelsItemRef.current?.getBoundingClientRect()
    if (!submenuRect || !otherModelsRect) {
      setNestedSubmenuStyle(null)
      return
    }

    const nestedHeight = nestedSubmenuRef.current?.offsetHeight
      ?? Math.max(MIN_MENU_HEIGHT, (otherModelOptions.length * 28) + 12)
    const nestedRightLeft = submenuRect.right + SUBMENU_GAP
    const nestedLeftLeft = submenuRect.left - OTHER_MODELS_SUBMENU_WIDTH - SUBMENU_GAP
    const nestedRightFits = nestedRightLeft + OTHER_MODELS_SUBMENU_WIDTH <= window.innerWidth - VIEWPORT_PADDING
    const nestedLeftFits = nestedLeftLeft >= VIEWPORT_PADDING
    const nestedRightSpace = window.innerWidth - VIEWPORT_PADDING - nestedRightLeft
    const nestedLeftSpace = submenuRect.left - SUBMENU_GAP - VIEWPORT_PADDING
    const nestedLeft = nestedRightFits || (!nestedLeftFits && nestedRightSpace >= nestedLeftSpace)
      ? nestedRightLeft
      : nestedLeftLeft
    const nextNestedSubmenuStyle = fixedPanelStyle(
      nestedLeft,
      otherModelsRect.top,
      OTHER_MODELS_SUBMENU_WIDTH,
      nestedHeight,
      undefined,
      OTHER_MODELS_SUBMENU_MAX_HEIGHT,
    )
    setNestedSubmenuStyle((current) => (
      areStylesEqual(current, nextNestedSubmenuStyle) ? current : nextNestedSubmenuStyle
    ))
  }, [displayedSubmenu, isOpen, otherModelOptions.length, showOtherModels])

  React.useLayoutEffect(() => {
    if (!isOpen) return undefined

    updateFloatingLayout()
    window.addEventListener('resize', updateFloatingLayout)
    window.addEventListener('scroll', updateFloatingLayout, true)
    return () => {
      window.removeEventListener('resize', updateFloatingLayout)
      window.removeEventListener('scroll', updateFloatingLayout, true)
    }
  }, [isOpen, updateFloatingLayout])

  React.useEffect(() => {
    if (!isOpen) return undefined
    const id = window.requestAnimationFrame(() => {
      focusFirstButton(activeSubmenuRef.current ?? mainMenuRef.current)
    })
    return () => window.cancelAnimationFrame(id)
  }, [focusRequest, isOpen])

  const focusActiveSubmenu = React.useCallback(() => {
    window.requestAnimationFrame(() => focusFirstButton(activeSubmenuRef.current))
  }, [])

  const handleMainMenuKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (focusSiblingMenuItem(event)) {
      event.preventDefault()
      return
    }

    if (event.key !== 'ArrowRight') return
    const activeElement = document.activeElement
    if (activeElement === modelMenuItemRef.current) {
      event.preventDefault()
      setActiveSubmenu('model')
      setShowOtherModels(false)
      focusActiveSubmenu()
      return
    }
    if (activeElement === speedMenuItemRef.current) {
      event.preventDefault()
      setActiveSubmenu('speed')
      setShowOtherModels(false)
      focusActiveSubmenu()
    }
  }, [focusActiveSubmenu])

  const handleSubmenuKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (focusSiblingMenuItem(event)) {
      event.preventDefault()
      return
    }

    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      if (displayedSubmenu === 'speed') {
        speedMenuItemRef.current?.focus()
      } else {
        modelMenuItemRef.current?.focus()
      }
      return
    }

    if (event.key !== 'ArrowRight' || displayedSubmenu !== 'model') return
    if (document.activeElement !== otherModelsItemRef.current || otherModelOptions.length === 0) return
    event.preventDefault()
    setShowOtherModels(true)
    window.requestAnimationFrame(() => focusFirstButton(nestedSubmenuRef.current))
  }, [displayedSubmenu, otherModelOptions.length])

  const handleNestedSubmenuKeyDown = React.useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (focusSiblingMenuItem(event)) {
      event.preventDefault()
      return
    }

    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      otherModelsItemRef.current?.focus()
    }
  }, [])

  return (
    <div ref={anchorRef} className="newtab-menu-anchor newtab-menu-anchor--right newtab-tiered-menu-anchor">
      {children}

      {isOpen ? (
        <>
          <div
            ref={mainMenuRef}
            className="newtab-tiered-menu"
            role="menu"
            onKeyDown={handleMainMenuKeyDown}
            style={mainMenuStyle ?? ({ '--newtab-tiered-menu-width': `${MAIN_MENU_WIDTH}px` } as React.CSSProperties)}
          >
            {showIntelligence ? (
              <>
                <div className="newtab-tiered-menu-heading">Intelligence</div>
                {intelligenceOptions.map((option) => {
                  const isSelected = option.id === intelligenceLevel

                  return (
                    <button
                      key={option.id}
                      type="button"
                      className="newtab-tiered-menu-item"
                      role="menuitemradio"
                      aria-checked={isSelected}
                      onClick={() => onSelectIntelligence(option.id)}
                    >
                      <span>{option.label}</span>
                      {isSelected ? <Check size={16} strokeWidth={2} /> : null}
                    </button>
                  )
                })}

                <div className="newtab-tiered-menu-divider" />
              </>
            ) : null}

            <button
              ref={modelMenuItemRef}
              type="button"
              className={`newtab-tiered-menu-item ${displayedSubmenu === 'model' ? 'is-active' : ''}`}
              role="menuitem"
              onMouseEnter={() => {
                setActiveSubmenu('model')
                setShowOtherModels(false)
              }}
              onFocus={() => {
                setActiveSubmenu('model')
                setShowOtherModels(false)
              }}
              onClick={() => {
                setActiveSubmenu('model')
                setShowOtherModels(false)
              }}
            >
              <span className="newtab-tiered-menu-icon-label">
                {fastSpeedEnabled ? (
                  <Zap size={16} strokeWidth={2.1} fill="currentColor" />
                ) : (
                  <Cpu size={16} strokeWidth={2} />
                )}
                <span>{modelOption.label}</span>
              </span>
              <ChevronRight size={16} strokeWidth={2} />
            </button>

            {showSpeed ? (
              <button
                ref={speedMenuItemRef}
                type="button"
                className={`newtab-tiered-menu-item ${displayedSubmenu === 'speed' ? 'is-active' : ''}`}
                role="menuitem"
                onMouseEnter={() => {
                  setActiveSubmenu('speed')
                  setShowOtherModels(false)
                }}
                onFocus={() => {
                  setActiveSubmenu('speed')
                  setShowOtherModels(false)
                }}
                onClick={() => {
                  setActiveSubmenu('speed')
                  setShowOtherModels(false)
                }}
              >
                <span>Speed</span>
                <ChevronRight size={16} strokeWidth={2} />
              </button>
            ) : null}
          </div>

          {displayedSubmenu === 'model' ? (
            <div
              ref={activeSubmenuRef}
              className={`newtab-tiered-submenu newtab-tiered-submenu--${submenuSide}`}
              role="menu"
              onKeyDown={handleSubmenuKeyDown}
              style={submenuStyle ?? undefined}
            >
              <div className="newtab-tiered-menu-heading">Model</div>
              {displayedPrimaryModelOptions.map((option) => {
                const isSelected = option.runtimeModelId === modelOption.runtimeModelId
                const supportsFastMode = modelSupportsFastMode(option)
                const showFastIcon = fastSpeedEnabled && supportsFastMode

                return (
                  <button
                    key={option.runtimeModelId}
                    type="button"
                    className="newtab-tiered-menu-item"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    onClick={() => onSelectModel(option)}
                  >
                    {showFastIcon ? (
                      <span className="newtab-tiered-menu-icon-label">
                        <Zap size={16} strokeWidth={2.1} fill="currentColor" />
                        <span>{option.label}</span>
                      </span>
                    ) : (
                      <span className="newtab-tiered-menu-item-label">{option.label}</span>
                    )}
                    {isSelected ? <Check size={16} strokeWidth={2} /> : null}
                  </button>
                )
              })}

              {otherModelOptions.length > 0 ? (
                <button
                  ref={otherModelsItemRef}
                  type="button"
                  className={`newtab-tiered-menu-item ${showOtherModels ? 'is-active' : ''}`}
                  role="menuitem"
                  onMouseEnter={() => setShowOtherModels(true)}
                  onFocus={() => setShowOtherModels(true)}
                  onClick={() => setShowOtherModels(true)}
                >
                  <span>Other models</span>
                  <ChevronRight size={16} strokeWidth={2} />
                </button>
              ) : null}

              {showOtherModels ? (
                <div
                  ref={nestedSubmenuRef}
                  className="newtab-tiered-nested-submenu"
                  role="menu"
                  onKeyDown={handleNestedSubmenuKeyDown}
                  style={nestedSubmenuStyle ?? undefined}
                >
                  {otherModelOptions.map((option) => {
                    const isSelected = option.runtimeModelId === modelOption.runtimeModelId
                    const supportsFastMode = modelSupportsFastMode(option)
                    const showFastIcon = fastSpeedEnabled && supportsFastMode

                    return (
                      <button
                        key={option.runtimeModelId}
                        type="button"
                        className="newtab-tiered-menu-item"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        onClick={() => onSelectModel(option)}
                      >
                        {showFastIcon ? (
                          <span className="newtab-tiered-menu-icon-label">
                            <Zap size={16} strokeWidth={2.1} fill="currentColor" />
                            <span>{option.label}</span>
                          </span>
                        ) : (
                          <span className="newtab-tiered-menu-item-label">{option.label}</span>
                        )}
                        {isSelected ? <Check size={16} strokeWidth={2} /> : null}
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {displayedSubmenu === 'speed' && showSpeed ? (
            <div
              ref={activeSubmenuRef}
              className={`newtab-tiered-submenu newtab-tiered-submenu--${submenuSide}`}
              role="menu"
              onKeyDown={handleSubmenuKeyDown}
              style={submenuStyle ?? undefined}
            >
              <div className="newtab-tiered-menu-heading">Speed</div>
              {speedOptions.map((option) => {
                const isSelected = option.id === speed

                return (
                  <button
                    key={option.id}
                    type="button"
                    className="newtab-tiered-menu-item newtab-tiered-menu-item--descriptive"
                    role="menuitemradio"
                    aria-checked={isSelected}
                    onClick={() => onSelectSpeed(option.id)}
                  >
                    <span className="newtab-tiered-menu-item-copy">
                      <span>{option.label}</span>
                      <span className="newtab-tiered-menu-description">{option.description}</span>
                    </span>
                    {isSelected ? <Check size={16} strokeWidth={2} /> : null}
                  </button>
                )
              })}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
