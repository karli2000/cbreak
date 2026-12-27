import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, type Bound, type Report, type Role } from '../api.ts'
import { useOnAuthError } from '../auth.tsx'
import { COPY, errorText } from '../copy.ts'
import { ActionBar } from '../components/ActionBar.tsx'
import { BanDeleted } from '../components/BanDeleted.tsx'
import { Snapshot } from '../components/Snapshot.tsx'

type Names = Map<string, { nickname: string; role: Role }>
const STATUSES: { value: Report['status']; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'dismissed', label: 'Dismissed' },
  { value: 'actioned', label: 'Actioned' },
]

/** PostgREST returns at most this many rows per request (`max_rows`), whatever limit is asked for. */
const MAX_ROWS = 1000

function age(iso: string): string {
  const min = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60_000))
  if (min < 60) return `${min} min ago`
  if (min < 1440) return `${Math.floor(min / 60)} h ago`
  return `${Math.floor(min / 1440)} d ago`
}

export function Reports({ api, pageSize = 50 }: { api: Bound; pageSize?: number }) {
  const onAuthError = useOnAuthError()
  const [status, setStatus] = useState<Report['status']>('open')
  const [items, setItems] = useState<Report[] | null>(null)
  const [nameMap, setNameMap] = useState<Names>(new Map())
  const [error, setError] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  /** The newest request is still out. Load more waits for it: it would continue a list that is about to be replaced. */
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)

  const gen = useRef(0)
  /** How many reports are on screen: a reload asks for that many again, so it never drops the pages loaded so far. */
  const shown = useRef(0)

  /** One page with the names of everyone in it. `after` = the reports it continues (Load more); without it, from the newest. */
  const fetchPage = useCallback(
    async (after: Report[] | null) => {
      const mine = ++gen.current
      busyRef.current = true
      setBusy(true)
      try {
        const last = after?.[after.length - 1]
        const limit = after ? pageSize : Math.min(MAX_ROWS, Math.max(pageSize, shown.current))
        const rows = await api.listReports(status, last ? { created_at: last.created_at, id: last.id } : undefined, limit)
        const ids = rows.flatMap((r) => [r.reporter_id, r.target_id].filter((x): x is string => x !== null))
        const nm = await api.names(ids)
        if (mine !== gen.current) return
        const all = after ? [...after, ...rows] : rows
        shown.current = all.length
        setNameMap((cur) => (after ? new Map([...cur, ...nm]) : nm))
        setItems(all)
        setMore(rows.length === limit)
        setError(null)
      } catch (e) {
        onAuthError(e)
        if (mine !== gen.current) return
        setError(errorText(e instanceof ApiError ? e.code : 'unknown'))
      } finally {
        if (mine === gen.current) {
          busyRef.current = false
          setBusy(false)
        }
      }
    },
    [api, status, pageSize, onAuthError],
  )
  const load = useCallback(() => fetchPage(null), [fetchPage])
  // What the items call after an action. An item may be gone by the time its request returns (its report
  // resolved, another status chosen): it must reload what is on screen then, not the status it was drawn for.
  const latest = useRef(load)
  const reload = useCallback(() => latest.current(), [])

  useEffect(() => {
    latest.current = load
    shown.current = 0
    setItems(null)
    setMore(false)
    setError(null)
    void load()
  }, [load])

  const loadMore = () => {
    if (!busyRef.current && items) void fetchPage(items)
  }

  return (
    <section aria-label="Reports">
      <label>
        Status{' '}
        <select value={status} onChange={(e) => setStatus(e.target.value as Report['status'])}>
          {STATUSES.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">{COPY.resolvedRetention}</p>
      {error && <p role="alert">{error}</p>}
      {items === null && !error && <p>Loading…</p>}
      {items?.length === 0 && <p className="muted">No {status} reports.</p>}
      <ul className="reports">
        {items?.map((r) => (
          <ReportItem key={r.id} r={r} names={nameMap} api={api} reload={reload} />
        ))}
      </ul>
      {more && items !== null && (
        <button type="button" className="more" disabled={busy} onClick={loadMore}>
          Load more
        </button>
      )}
    </section>
  )
}

function ReportItem({ r, names, api, reload }: { r: Report; names: Names; api: Bound; reload: () => Promise<void> }) {
  const onAuthError = useOnAuthError()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const who = (id: string | null) => (id ? (names.get(id)?.nickname ?? 'deleted user') : 'deleted user')
  const target = r.target_id ? { userId: r.target_id, nickname: who(r.target_id) } : null
  // after a rename the snapshot still shows the old name; say so, since both belong to one person.
  // A deleted account has no name left but the one stored with the reported message.
  const stored = r.snapshot.message?.nickname
  const known = r.target_id !== null && names.has(r.target_id)
  const was = stored && (r.target_id === null || (known && stored !== who(r.target_id))) ? stored : null

  async function resolve(status: 'dismissed' | 'actioned') {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.resolveReport(r.id, status)
      await reload()
    } catch (e) {
      onAuthError(e)
      setError(errorText(e instanceof ApiError ? e.code : 'unknown'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className="report">
      <h2>{`${who(r.reporter_id)} → ${who(r.target_id)}${was ? ` (was ${was})` : ''}`}</h2>
      <p className="muted">
        {r.room !== null ? `${r.room} · ${r.instance}` : 'no room'} · <time dateTime={r.created_at}>{age(r.created_at)}</time>
      </p>
      <p className="snap-body">{r.reason}</p>
      <Snapshot snapshot={r.snapshot} highlightId={r.message_id} />
      {r.status === 'open' && (
        <>
          {target ? (
            <ActionBar target={target} messageId={r.message_id} actions={['delete', 'mute', 'ban']} api={api} onDone={() => void reload()} />
          ) : (
            <BanDeleted reportId={r.id} api={api} />
          )}
          <div className="actions-buttons">
            <button type="button" disabled={busy} onClick={() => void resolve('dismissed')}>
              Dismiss
            </button>
            <button type="button" disabled={busy} onClick={() => void resolve('actioned')}>
              Mark actioned
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </li>
  )
}
