import type { Report } from '../api.ts'
import { COPY } from '../copy.ts'
import { MessageRow } from './MessageRow.tsx'

/** Chat context of a report. All user content is plain text children. */
export function Snapshot({ snapshot, highlightId }: { snapshot: Report['snapshot']; highlightId: number | null }) {
  const lines = snapshot.context
  return (
    <div className="snapshot">
      {lines.length === 0 && snapshot.message === null && <p className="muted">No context.</p>}
      <ul className="snap-lines">
        {lines.map((l) => (
          <li key={l.id} className={l.id === highlightId ? 'snap-line snap-hl' : 'snap-line'} aria-current={l.id === highlightId ? 'true' : undefined}>
            <MessageRow nickname={l.nickname} body={l.body} time={l.created_at} deleted={l.deleted === true} />
          </li>
        ))}
      </ul>
      <p className="muted snap-note">{COPY.retention}</p>
    </div>
  )
}
