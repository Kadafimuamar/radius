import * as React from 'react'
import { LazyMotion, m, type HTMLMotionProps } from 'framer-motion'

// A collapsed run, a short file list and a populated transcript don't mount
// animated elements. Load the DOM animator only when an element needs it.
const animationFeatures = () => import('framer-motion').then(module => module.domAnimation)

export const TranscriptMotion = React.forwardRef<HTMLDivElement, HTMLMotionProps<'div'>>(
  function TranscriptMotion(props, ref) {
    return (
      <LazyMotion features={animationFeatures}>
        <m.div {...props} ref={ref} />
      </LazyMotion>
    )
  },
)
