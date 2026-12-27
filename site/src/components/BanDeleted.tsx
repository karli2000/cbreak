import { useId, useRef, useState } from 'react'
import { ApiError, type Bound } from '../api.ts'
import { useOnAuthError } from '../auth.tsx'
import { COPY, errorText } from '../copy.ts'
import { useConfirm } from './confirm.ts'

/**
 * For a report whose account deleted itself: bans the GitHub account behind it (`mod_ban_deleted`,
 * possible for 30 days after the deletion). The report is the key, because the nickname may belong to
 * someone else by now. Nothing in the list changes afterwards, so the outcome is said here.
 */
export function BanDeleted({ reportId, api }: { reportId: number; api: Bound }) {
  const onAuthError = useOnAuthError()
  const id = useId()
  const confirm = useConfirm()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const running = useRef(false)

  if (done) return <p role="status">{COPY.banDeletedDone}</p>

  async function ban(text: string) {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError(null)
    try {
      await api.banDeleted(reportId, text)
      setDone(true)
    } catch (e) {
      onAuthError(e)
      const code = e instanceof ApiError ? e.code : 'unknown'
      setError(code === 'not_found' ? COPY.banDeletedGone : errorText(code))
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  const onBan = () => {
    const trimmed = reason.trim()
    if (!trimmed) {
      setError(COPY.reasonRequired)
      return
    }
    setError(null)
    if (confirm.press()) void ban(trimmed)
  }

  return (
    <div className="actions">
      <p className="muted">{COPY.banDeletedHint}</p>
      <label htmlFor={id}>Reason</label>{' '}
      <input id={id} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
      <div className="actions-buttons">
        <button type="button" disabled={busy} onClick={onBan}>
          {confirm.confirming ? 'Confirm ban' : 'Ban deleted account'}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
