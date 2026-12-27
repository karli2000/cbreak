import type { ReactNode } from 'react'
import { nickColor } from '../../../plugin/hooks/lib/format.ts'

/**
 * One chat line in columns: who, and what in a column of its own (the grid is in styles.css). Written
 * inline as `nick: text`, the wrapped rows of a long or padded message started at the left edge, where
 * a row such as `admin: …` read like another person's line. A `time` stands before the name, on a
 * narrow screen on a row of its own. All user content is plain text children. `children` must be one
 * button; it comes after the text (the live view's menu).
 */
export function MessageRow({
  nickname,
  body,
  time,
  deleted = false,
  children,
}: {
  nickname: string
  body: string
  time?: string
  deleted?: boolean
  children?: ReactNode
}) {
  return (
    <div className="msg-row">
      {time !== undefined && (
        <time className="msg-time muted" dateTime={time}>
          {new Date(time).toLocaleTimeString()}
        </time>
      )}
      <span className="msg-who">
        <strong style={{ color: nickColor(nickname) }}>{nickname}</strong>:
      </span>
      <span className="msg-body snap-body">
        {body}
        {deleted && <span className="muted"> (deleted)</span>}
      </span>
      {children}
    </div>
  )
}
