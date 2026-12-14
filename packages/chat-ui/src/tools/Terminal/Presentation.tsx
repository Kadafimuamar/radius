import * as React from 'react'
import { ChevronDown, ChevronRight, CircleX, SquareTerminal } from 'lucide-react'
import { BoundedStreamView } from '../../components/BoundedStreamView'
import { GradientSpinner } from '../../components/GradientSpinner'
import { capOutputForDisplay } from '../output-cap'

export interface TerminalToolPresentationProps {
  active: boolean
  wasCancelled: boolean
  hasError: boolean
  command: string
  output: string
  shimmerStyle?: React.CSSProperties
}

const HEAD_LINES = 3
const TAIL_LINES = 2
const COLLAPSED_VISIBLE_LINES = HEAD_LINES + TAIL_LINES

function truncateOutputLines(
  lines: string[],
  headCount: number,
  tailCount: number,
  expanded: boolean
): { visibleLines: string[]; omittedCount: number; showEllipsis: boolean } {
  if (expanded || lines.length <= headCount + tailCount) {
    return { visibleLines: lines, omittedCount: 0, showEllipsis: false }
  }

  const headLines = lines.slice(0, headCount)
  const tailLines = lines.slice(-tailCount)
  const omittedCount = lines.length - headCount - tailCount

  return {
    visibleLines: [...headLines, ...tailLines],
    omittedCount,
    showEllipsis: true,
  }
}

const BOLD_COMMANDS = new Set([
  'cd', 'ls', 'cat', 'head', 'tail', 'echo', 'grep', 'find', 'mkdir', 'rm', 'cp', 'mv',
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'deno',
  'git', 'gh', 'make', 'docker', 'curl', 'wget',
  'pip', 'python', 'python3', 'go', 'cargo', 'rustc',
  'sed', 'awk', 'sort', 'uniq', 'wc', 'xargs', 'chmod', 'chown',
  'sleep', 'kill', 'ps', 'top', 'which', 'env', 'export', 'source',
  'tsc', 'tsx', 'vite', 'esbuild', 'webpack', 'jest', 'vitest',
])

function renderCommandWithBoldKeywords(command: string): React.ReactNode {
  const tokens = command.split(/(\s+)/)
  return tokens.map((token, i) => {
    if (BOLD_COMMANDS.has(token)) {
      return <span key={i} className="font-semibold">{token}</span>
    }
    return <React.Fragment key={i}>{token}</React.Fragment>
  })
}

/**
 * Standalone command row. Collapsed it is a one-line row in the shared tool
 * recipe (see Write/Subagent presentations: text-sm/leading-5, neutral gray,
 * size-3.5 glyph at opacity-75, shimmer only while active) — the bordered
 * card chrome exists only while the output disclosure is open. Clicking the
 * row toggles the terminal output panel beneath it.
 */
export function TerminalToolPresentation({
  active,
  wasCancelled,
  hasError,
  command,
  output,
  shimmerStyle,
}: TerminalToolPresentationProps) {
  const [isHovered, setIsHovered] = React.useState(false)
  const [isExpanded, setIsExpanded] = React.useState(false)
  const [outputExpanded, setOutputExpanded] = React.useState(false)

  const headerTitle = active ? 'Running' : 'Ran'
  // Safety cap: bound pathologically large stdout so even the fully-expanded
  // view (and the retained lines array) cannot mount millions of lines, which
  // is a primary driver of the renderer's V8 memory-cage exhaustion crash.
  // Normal-sized command output (below the threshold) is left untouched.
  const cappedOutput = React.useMemo(
    () =>
      capOutputForDisplay(output ?? '', {
        thresholdChars: 200_000,
        headChars: 160_000,
        tailChars: 40_000,
        headLines: 4_000,
        tailLines: 1_000,
      }).text,
    [output]
  )
  const outputLines = React.useMemo(() => (cappedOutput ? cappedOutput.split('\n') : []), [cappedOutput])
  const { visibleLines, omittedCount, showEllipsis } = React.useMemo(
    () => truncateOutputLines(outputLines, HEAD_LINES, TAIL_LINES, outputExpanded),
    [outputLines, outputExpanded]
  )
  const needsCollapse = outputLines.length > COLLAPSED_VISIBLE_LINES

  // The "+N lines" button unmounts once the output is expanded, so hand focus
  // to the output toggle instead of letting it fall back to the document body.
  const outputToggleRef = React.useRef<HTMLButtonElement>(null)
  const focusOutputToggleRef = React.useRef(false)
  React.useEffect(() => {
    if (!outputExpanded || !focusOutputToggleRef.current) return
    focusOutputToggleRef.current = false
    outputToggleRef.current?.focus()
  }, [outputExpanded])

  const renderIcon = () => {
    if (isHovered && isExpanded) {
      return <ChevronDown className="size-3.5 shrink-0 text-current opacity-75" />
    }

    if (isHovered && !isExpanded) {
      return <ChevronRight className="size-3.5 shrink-0 text-current opacity-75" />
    }

    if (active) {
      return <GradientSpinner size={14} className="shrink-0 text-(--chat-browser-accent)" />
    }
    if (wasCancelled || hasError) {
      return <CircleX className="size-3.5 shrink-0 text-current opacity-75" />
    }
    return <SquareTerminal className="size-3.5 shrink-0 text-current opacity-75" />
  }

  return (
    <div
      className="flex w-full flex-col text-neutral-400 dark:text-neutral-500"
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
    >
      <button
        type="button"
        aria-expanded={isExpanded}
        className="inline-flex w-fit max-w-full cursor-pointer items-center gap-1 self-start text-left leading-5"
        onClick={() => setIsExpanded(!isExpanded)}
      >
        {renderIcon()}
        <span
          className="flex min-w-0 max-w-[min(56rem,calc(100vw-10rem))] items-center gap-1 overflow-hidden truncate text-sm leading-5"
          style={active ? shimmerStyle : undefined}
        >
          <span className="shrink-0">{headerTitle}</span>
          <span className="min-w-0 truncate">{command}</span>
        </span>
      </button>

      {isExpanded && (
        <div className="mt-1 overflow-hidden rounded-lg border border-(--chat-surface-border) text-xs">
          {active ? (
            <BoundedStreamView active maxHeight={200} className="px-2 py-1.5 scrollbar-hide">
              <div className="flex items-start gap-1.5 text-xs leading-snug">
                <span className="shrink-0 text-(--browser-chrome-icon)">$</span>
                <span className="break-all whitespace-pre-wrap text-(--chat-message-text)">{renderCommandWithBoldKeywords(command)}</span>
              </div>
              {outputLines.length > 0 && (
                <div className="mt-1 text-xs leading-snug text-(--browser-chrome-icon)">
                  {outputLines.map((line, index) => (
                    <div key={index} className="break-all whitespace-pre-wrap">
                      {line}
                    </div>
                  ))}
                </div>
              )}
            </BoundedStreamView>
          ) : (
            <div className="relative">
              <div
                className="px-2 py-1.5 scrollbar-hide"
                style={{
                  maxHeight: outputExpanded ? 280 : undefined,
                  overflowX: 'auto',
                  overflowY: outputExpanded ? 'auto' : 'hidden',
                }}
              >
                <div className="flex items-start gap-1.5 text-xs leading-snug">
                  <span className="shrink-0 text-(--browser-chrome-icon)">$</span>
                  <span className="break-all whitespace-pre-wrap text-(--chat-message-text)">{renderCommandWithBoldKeywords(command)}</span>
                </div>

                {visibleLines.length > 0 && (
                  <div className="mt-1 text-xs leading-snug text-(--browser-chrome-icon)">
                    {visibleLines.slice(0, showEllipsis ? HEAD_LINES : visibleLines.length).map((line, index) => (
                      <div key={`head-${index}`} className="break-all whitespace-pre-wrap">
                        {line}
                      </div>
                    ))}

                    {showEllipsis && (
                      <button
                        type="button"
                        onClick={() => {
                          focusOutputToggleRef.current = true
                          setOutputExpanded(true)
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 py-0.5 text-left text-(--browser-chrome-icon) hover:text-(--browser-chrome-icon-hover)"
                      >
                        <span>+{omittedCount} lines</span>
                        <span className="h-px flex-1 bg-(--chat-surface-border)" />
                      </button>
                    )}

                    {showEllipsis &&
                      visibleLines.slice(HEAD_LINES).map((line, index) => (
                        <div key={`tail-${index}`} className="break-all whitespace-pre-wrap">
                          {line}
                        </div>
                      ))}
                  </div>
                )}
              </div>

              {needsCollapse && (
                <button
                  ref={outputToggleRef}
                  type="button"
                  aria-expanded={outputExpanded}
                  aria-label={outputExpanded ? 'Collapse output' : 'Expand output'}
                  className="flex w-full cursor-pointer items-center justify-center py-0.5"
                  onClick={() => setOutputExpanded(!outputExpanded)}
                >
                  <ChevronDown className={`size-3 text-(--browser-chrome-icon) ${outputExpanded ? 'rotate-180' : ''}`} />
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
