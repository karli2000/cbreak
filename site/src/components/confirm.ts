import { useEffect, useRef, useState } from 'react'

const CONFIRM_MS = 5000
/** Clicks this soon after arming are ignored: a double-click on Ban must not count as Confirm ban. */
export const ARM_MS = 500

/**
 * A two-click confirmation for a button that changes its own label. `press()` arms it for 5 s and
 * returns false; a second press at least ARM_MS later returns true (the same button sits in the same
 * place, so anything sooner is the second half of a double-click). `reset()` disarms.
 */
export function useConfirm(): { confirming: boolean; press(): boolean; reset(): void } {
  const [confirming, setConfirming] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const armedAt = useRef(0)
  useEffect(() => () => clearTimeout(timer.current), [])

  const reset = () => {
    clearTimeout(timer.current)
    setConfirming(false)
  }
  const press = (): boolean => {
    if (!confirming) {
      setConfirming(true)
      armedAt.current = Date.now()
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setConfirming(false), CONFIRM_MS)
      return false
    }
    if (Date.now() - armedAt.current < ARM_MS) return false
    reset()
    return true
  }
  return { confirming, press, reset }
}
