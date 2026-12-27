import { describe, expect, jest, test } from 'bun:test'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { AuthProvider } from '../auth.tsx'
import { ARM_MS } from '../components/ActionBar.tsx'
import { ApiError, type Report, type Role } from '../api.ts'
import { COPY } from '../copy.ts'
import { fakeApi } from '../fake-api.ts'
import { Reports } from './Reports.tsx'

const client = {
  auth: {
    getSession: async () => ({ data: { session: { user: { id: 'm1' } } } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    signOut: async () => ({ error: null }),
  },
} as unknown as SupabaseClient

function report(over: Partial<Report> = {}): Report {
  return {
    id: 7,
    reporter_id: 'r1',
    target_id: 't1',
    message_id: 100,
    room: 'lobby',
    instance: 1,
    reason: 'spam links',
    snapshot: {
      message: { id: 100, nickname: 'troll', body: 'buy now', created_at: '2026-11-12T10:00:00Z' },
      context: [
        { id: 99, nickname: 'lena', body: 'hello there', created_at: '2026-11-12T09:59:00Z' },
        { id: 100, nickname: 'troll', body: 'buy now', created_at: '2026-11-12T10:00:00Z' },
        { id: 101, nickname: 'lena', body: 'gone line', created_at: '2026-11-12T10:01:00Z', deleted: true },
      ],
    },
    status: 'open',
    handled_by: null,
    handled_at: null,
    created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
    ...over,
  }
}

const nameMap = () =>
  new Map<string, { nickname: string; role: Role }>([
    ['r1', { nickname: 'lena', role: 'user' }],
    ['t1', { nickname: 'troll', role: 'user' }],
  ])

function setup(over: Parameters<typeof fakeApi>[0] = {}, reports: Report[] = [report()]) {
  const api = fakeApi({
    listReports: async (status) => reports.filter((r) => r.status === status),
    names: async () => nameMap(),
    ...over,
  })
  render(
    <AuthProvider client={client}>
      <Reports api={api} />
    </AuthProvider>,
  )
  return api
}

const names = (api: ReturnType<typeof fakeApi>) => api.calls.map((c) => c.name)

describe('reports', () => {
  test('lists open reports with names and snapshot', async () => {
    setup()
    expect(await screen.findByText('spam links')).toBeTruthy()
    expect(screen.getByText('lena → troll')).toBeTruthy()
    expect(screen.getByText(/lobby · 1/)).toBeTruthy()
    expect(screen.getByText('hello there')).toBeTruthy()
    expect(screen.getByText('(deleted)')).toBeTruthy()
    expect(screen.getByText(COPY.retention)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy()
  })

  test('states how long resolved reports are kept', async () => {
    setup()
    expect(await screen.findByText('Resolved reports are kept 90 days.')).toBeTruthy()
    expect(COPY.resolvedRetention).toBe('Resolved reports are kept 90 days.')
  })

  test('a deleted account shows deleted user', async () => {
    setup({}, [report({ reporter_id: null })])
    expect(await screen.findByText('deleted user → troll')).toBeTruthy()
  })

  test('dismiss resolves and removes the item', async () => {
    const reports = [report()]
    const api = setup({
      resolveReport: async (id, status) => {
        reports.find((r) => r.id === id)!.status = status
      },
    }, reports)
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByText('spam links')).toBeNull())
    expect(api.calls.find((c) => c.name === 'resolveReport')!.args).toEqual([7, 'dismissed'])
  })

  test('expired message: delete explains, resolve still works', async () => {
    const api = setup({
      deleteMessage: async () => {
        throw new ApiError('not_found')
      },
      resolveReport: async () => {},
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Delete message' }))
    expect(await screen.findByText(COPY.expiredMessage)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Mark actioned' }))
    await waitFor(() => expect(api.calls.some((c) => c.name === 'resolveReport')).toBe(true))
    expect(api.calls.find((c) => c.name === 'resolveReport')!.args).toEqual([7, 'actioned'])
  })

  test('mute 1h needs a reason', async () => {
    const api = setup({ mute: async () => {} })
    fireEvent.click(await screen.findByRole('button', { name: 'Mute 1h' }))
    expect(await screen.findByText('A reason is required.')).toBeTruthy()
    expect(names(api)).not.toContain('mute')
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'spamming' } })
    fireEvent.click(screen.getByRole('button', { name: 'Mute 1h' }))
    await waitFor(() => expect(names(api)).toContain('mute'))
    expect(api.calls.find((c) => c.name === 'mute')!.args).toEqual(['t1', 60, 'spamming'])
  })

  test('ban asks for confirmation', async () => {
    const api = setup({ ban: async () => {} })
    await screen.findByText('spam links')
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'scam' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ban' }))
    expect(names(api)).not.toContain('ban')
    // a click right after arming (a double-click) is ignored
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm ban' }))
    expect(names(api)).not.toContain('ban')
    await Bun.sleep(ARM_MS + 20)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm ban' }))
    await waitFor(() => expect(names(api)).toContain('ban'))
    expect(api.calls.find((c) => c.name === 'ban')!.args).toEqual(['t1', 'scam'])
  })

  test('another action disarms an armed ban', async () => {
    const api = setup({ mute: async () => {}, ban: async () => {} })
    await screen.findByText('spam links')
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'scam' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ban' }))
    expect(screen.getByRole('button', { name: 'Confirm ban' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Mute 10m' }))
    await waitFor(() => expect(names(api)).toContain('mute'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm ban' }) === null).toBe(true))
    expect(names(api)).not.toContain('ban')
  })

  test('arming the ban takes the reason-required line away', async () => {
    setup({ ban: async () => {} })
    await screen.findByText('spam links')
    fireEvent.click(screen.getByRole('button', { name: 'Ban' }))
    expect(await screen.findByText(COPY.reasonRequired)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'scam' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ban' }))
    expect(screen.getByRole('button', { name: 'Confirm ban' })).toBeTruthy()
    expect(screen.queryByText(COPY.reasonRequired)).toBeNull()
  })

  test('buttons are disabled while a call runs', async () => {
    let release: () => void = () => {}
    const api = setup({ mute: () => new Promise<void>((r) => (release = r)) })
    await screen.findByText('spam links')
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'x' } })
    const btn = screen.getByRole('button', { name: 'Mute 10m' }) as HTMLButtonElement
    fireEvent.click(btn)
    fireEvent.click(btn)
    expect(api.calls.filter((c) => c.name === 'mute').length).toBe(1)
    expect(btn.disabled).toBe(true)
    release()
    await waitFor(() => expect(btn.disabled).toBe(false))
  })

  test('snapshot content renders as text', async () => {
    const word = 'x'.repeat(280)
    const evil = '<img src=x onerror=alert(1)>'
    const r = report({
      snapshot: {
        message: null,
        context: [
          { id: 1, nickname: 'a', body: evil, created_at: '2026-11-12T10:00:00Z' },
          { id: 2, nickname: 'b', body: word, created_at: '2026-11-12T10:00:01Z' },
        ],
      },
      message_id: null,
    })
    setup({}, [r])
    expect(await screen.findByText(evil)).toBeTruthy()
    expect(document.querySelector('img')).toBeNull()
    const el = screen.getByText(word)
    expect(el.className).toContain('snap-body')
  })

  test('a slow old load cannot overwrite a newer filter', async () => {
    let releaseOpen: () => void = () => {}
    const open = [report()]
    const dismissed = [report({ id: 8, status: 'dismissed', reason: 'old one' })]
    const api = setup({
      listReports: (status) =>
        status === 'open' ? new Promise((r) => (releaseOpen = () => r(open))) : Promise.resolve(dismissed),
    })
    await waitFor(() => expect(names(api)).toContain('listReports'))
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'dismissed' } })
    expect(await screen.findByText('old one')).toBeTruthy()
    releaseOpen()
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.getByText('old one')).toBeTruthy()
    expect(screen.queryByText('spam links')).toBeNull()
    expect(api.calls.filter((c) => c.name === 'listReports').map((c) => c.args[0])).toEqual(['open', 'dismissed'])
  })

  test('buttons re-enable and the error shows when the reload fails', async () => {
    let n = 0
    setup({
      listReports: async () => {
        if (n++ === 0) return [report()]
        throw new ApiError('network')
      },
      resolveReport: async () => {},
    })
    const btn = (await screen.findByRole('button', { name: 'Dismiss' })) as HTMLButtonElement
    fireEvent.click(btn)
    expect(await screen.findByText("Can't reach the server. Check your connection.")).toBeTruthy()
    await waitFor(() => expect(btn.disabled).toBe(false))
    expect((screen.getByRole('button', { name: 'Mark actioned' }) as HTMLButtonElement).disabled).toBe(false)
  })

  test('a report with a deleted target offers only the ban of the deleted account, and resolves', async () => {
    const api = setup({ resolveReport: async () => {} }, [report({ target_id: null, message_id: null })])
    await screen.findByText('spam links')
    expect(screen.getByRole('button', { name: 'Ban deleted account' })).toBeTruthy()
    expect(screen.getByText(COPY.banDeletedHint)).toBeTruthy()
    for (const name of ['Delete message', 'Mute 10m', 'Mute 1h', 'Mute 24h', 'Ban']) expect(screen.queryByRole('button', { name })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Mark actioned' }))
    await waitFor(() => expect(names(api)).toContain('resolveReport'))
  })

  test('a deleted target shows the nickname stored with the reported message', async () => {
    setup({}, [report({ target_id: null })])
    expect(await screen.findByText('lena → deleted user (was troll)')).toBeTruthy()
  })

  test('ban deleted account: needs a reason and a second click, sends the report id, then says so', async () => {
    const api = setup({ banDeleted: async () => {} }, [report({ target_id: null })])
    await screen.findByText('spam links')
    fireEvent.click(screen.getByRole('button', { name: 'Ban deleted account' }))
    expect(await screen.findByText(COPY.reasonRequired)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: ' ran from a ban ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ban deleted account' }))
    expect(screen.queryByText(COPY.reasonRequired)).toBeNull()
    // a click right after arming (a double-click) is ignored
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm ban' }))
    expect(names(api)).not.toContain('banDeleted')
    await Bun.sleep(ARM_MS + 20)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm ban' }))
    expect(await screen.findByText(COPY.banDeletedDone)).toBeTruthy()
    expect(api.calls.filter((c) => c.name === 'banDeleted').map((c) => c.args)).toEqual([[7, 'ran from a ban']])
    // done: no second ban from this report, and the report is still there to be marked
    expect(screen.queryByRole('button', { name: 'Ban deleted account' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Mark actioned' })).toBeTruthy()
    expect(api.calls.filter((c) => c.name === 'listReports').length).toBe(1)
  })

  test('ban deleted account: says why when the account is out of reach or ranks too high', async () => {
    let code = 'not_found'
    setup(
      {
        banDeleted: async () => {
          throw new ApiError(code)
        },
      },
      [report({ target_id: null })],
    )
    await screen.findByText('spam links')
    const press = async () => {
      fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'x' } })
      fireEvent.click(screen.getByRole('button', { name: 'Ban deleted account' }))
      await Bun.sleep(ARM_MS + 20)
      fireEvent.click(screen.getByRole('button', { name: 'Confirm ban' }))
    }
    await press()
    expect(await screen.findByText(COPY.banDeletedGone)).toBeTruthy()
    code = 'forbidden'
    await press()
    expect(await screen.findByText("You can't act on someone with the same or a higher role.")).toBeTruthy()
    expect(screen.queryByText(COPY.banDeletedDone)).toBeNull()
  })

  test('a snapshot line is two columns: who, and the text in a column of its own', async () => {
    setup()
    const body = await screen.findByText('hello there')
    expect(body.className).toContain('msg-body')
    const row = body.parentElement!
    expect(row.className).toBe('msg-row')
    expect([...row.children].map((c) => c.className)).toEqual(['msg-time muted', 'msg-who', 'msg-body snap-body'])
    expect(row.querySelector('.msg-who')!.textContent).toBe('lena:')
    // the highlight and the deleted mark still sit on their lines
    expect(screen.getByText('buy now').closest('li')!.className).toContain('snap-hl')
    expect(screen.getByText('gone line').textContent).toBe('gone line (deleted)')
  })

  test('ban confirmation expires after 5 s', async () => {
    jest.useFakeTimers()
    try {
      const api = setup({ ban: async () => {} })
      await screen.findByText('spam links')
      fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'scam' } })
      fireEvent.click(screen.getByRole('button', { name: 'Ban' }))
      expect(screen.getByRole('button', { name: 'Confirm ban' })).toBeTruthy()
      await act(async () => {
        jest.advanceTimersByTime(5100)
      })
      expect(screen.queryByRole('button', { name: 'Confirm ban' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Ban' }))
      expect(names(api)).not.toContain('ban')
    } finally {
      jest.useRealTimers()
    }
  })

  describe('paging', () => {
    const many = (n: number, from = 100) =>
      Array.from({ length: n }, (_, i) =>
        report({ id: from - i, reason: `reason ${from - i}`, created_at: new Date(Date.UTC(2026, 10, 12, 10, 0, from - i)).toISOString() }),
      )
    /** A backend holding `all` (newest first) that answers like the real one: status, cursor, limit. */
    const paged = (all: Report[]) => async (status: Report['status'], before?: { created_at: string; id: number }, limit = 50) => {
      const rows = all.filter((r) => r.status === status)
      const start = before ? rows.findIndex((r) => r.id === before.id) + 1 : 0
      return rows.slice(start, start + limit)
    }
    function setupPaged(all: Report[], over: Parameters<typeof fakeApi>[0] = {}) {
      const api = fakeApi({ listReports: paged(all), names: async () => nameMap(), ...over })
      render(
        <AuthProvider client={client}>
          <Reports api={api} pageSize={2} />
        </AuthProvider>,
      )
      return api
    }
    const lists = (api: ReturnType<typeof fakeApi>) => api.calls.filter((c) => c.name === 'listReports').map((c) => c.args)

    test('load more asks for the reports before the last one shown and appends them', async () => {
      const all = many(5)
      const api = setupPaged(all)
      expect(await screen.findByText('reason 99')).toBeTruthy()
      expect(screen.queryByText('reason 98')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      expect(await screen.findByText('reason 97')).toBeTruthy()
      expect(screen.getByText('reason 100')).toBeTruthy()
      expect(lists(api)).toEqual([
        ['open', undefined, 2],
        ['open', { created_at: all[1]!.created_at, id: 99 }, 2],
      ])
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      expect(await screen.findByText('reason 96')).toBeTruthy()
      // the last page was short: nothing more to load
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' }) === null).toBe(true))
      expect(document.querySelectorAll('li.report').length).toBe(5)
    })

    test('no load more when the first page is short', async () => {
      setupPaged(many(1))
      expect(await screen.findByText('reason 100')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
    })

    test('resolving a report on a later page reloads everything shown, not just the first page', async () => {
      const all = many(5)
      const api = setupPaged(all, {
        resolveReport: async (id, status) => {
          all.find((r) => r.id === id)!.status = status
        },
      })
      await screen.findByText('reason 99')
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      await screen.findByText('reason 97')
      const third = screen.getByText('reason 98').closest('li')!
      fireEvent.click(within(third).getByRole('button', { name: 'Dismiss' }))
      // compared to a boolean: a failing toBeNull() prints the element it got, and printing a happy-dom node takes seconds
      await waitFor(() => expect(screen.queryByText('reason 98') === null).toBe(true))
      expect(lists(api).at(-1)).toEqual(['open', undefined, 4])
      // the four asked for are the four that are left: all of them show, and none is lost behind the first page
      for (const id of [100, 99, 97, 96]) expect(screen.getByText(`reason ${id}`)).toBeTruthy()
    })

    test('changing the status starts again at the first page', async () => {
      const all = [...many(3), report({ id: 1, status: 'dismissed', reason: 'old one' })]
      const api = setupPaged(all)
      await screen.findByText('reason 99')
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      await screen.findByText('reason 98')
      fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'dismissed' } })
      expect(await screen.findByText('old one')).toBeTruthy()
      expect(lists(api).at(-1)).toEqual(['dismissed', undefined, 2])
    })

    test('no load more while a reload is out: its answer must not be replaced by an older list', async () => {
      const all = many(5)
      const real = paged(all)
      let hold = false
      let release: () => void = () => {}
      const api = setupPaged(all, {
        listReports: (status, before, limit) =>
          hold ? new Promise((r) => (release = () => void real(status, before, limit).then(r))) : real(status, before, limit),
        resolveReport: async (id, status) => {
          all.find((r) => r.id === id)!.status = status
          hold = true
        },
      })
      await screen.findByText('reason 99')
      const first = screen.getByText('reason 100').closest('li')!
      fireEvent.click(within(first).getByRole('button', { name: 'Dismiss' }))
      await waitFor(() => expect(lists(api).length).toBe(2)) // the reload is out
      const more = screen.getByRole('button', { name: 'Load more' }) as HTMLButtonElement
      expect(more.disabled).toBe(true)
      fireEvent.click(more)
      expect(lists(api).length).toBe(2)
      hold = false
      release()
      await waitFor(() => expect(screen.queryByText('reason 100') === null).toBe(true))
      expect(screen.getByText('reason 98')).toBeTruthy()
      await waitFor(() => expect((screen.getByRole('button', { name: 'Load more' }) as HTMLButtonElement).disabled).toBe(false))
    })

    test('an action that returns after the status changed reloads the status on screen, not its own', async () => {
      const all = [...many(3), report({ id: 1, status: 'dismissed', reason: 'old one' })]
      let release: () => void = () => {}
      const api = setupPaged(all, {
        resolveReport: (id, status) =>
          new Promise<void>((r) => {
            release = () => {
              all.find((x) => x.id === id)!.status = status
              r()
            }
          }),
      })
      await screen.findByText('reason 99')
      const first = screen.getByText('reason 100').closest('li')!
      fireEvent.click(within(first).getByRole('button', { name: 'Mark actioned' }))
      fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'dismissed' } })
      expect(await screen.findByText('old one')).toBeTruthy()
      const before = lists(api).length
      release()
      await waitFor(() => expect(lists(api).length).toBe(before + 1))
      expect(lists(api).at(-1)![0]).toBe('dismissed')
      await new Promise((r) => setTimeout(r, 20))
      expect(screen.getByText('old one')).toBeTruthy()
      expect(document.querySelectorAll('li.report').length).toBe(1)
      expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    })

    test('names of a later page are added to the ones already known', async () => {
      const all = many(4).map((r, i) => ({ ...r, reporter_id: `r${i}`, target_id: `t${i}` }))
      const known = new Map<string, { nickname: string; role: Role }>()
      for (let i = 0; i < 4; i++) known.set(`r${i}`, { nickname: `rep${i}`, role: 'user' }).set(`t${i}`, { nickname: `tar${i}`, role: 'user' })
      // like the real one: only the ids asked for
      setupPaged(all, { names: async (ids) => new Map(ids.filter((id) => known.has(id)).map((id) => [id, known.get(id)!])) })
      expect(await screen.findByText('rep1 → tar1 (was troll)')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      expect(await screen.findByText('rep3 → tar3 (was troll)')).toBeTruthy()
      expect(screen.getByText('rep0 → tar0 (was troll)')).toBeTruthy()
    })

    test('a load more that answers after the status changed is dropped', async () => {
      let release: () => void = () => {}
      const all = [...many(3), report({ id: 1, status: 'dismissed', reason: 'old one' })]
      const real = paged(all)
      setupPaged(all, {
        listReports: (status, before, limit) =>
          before ? new Promise((r) => (release = () => void real(status, before, limit).then(r))) : real(status, before, limit),
      })
      await screen.findByText('reason 99')
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
      fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'dismissed' } })
      expect(await screen.findByText('old one')).toBeTruthy()
      release()
      await new Promise((r) => setTimeout(r, 20))
      expect(screen.queryByText('reason 98')).toBeNull()
      expect(document.querySelectorAll('li.report').length).toBe(1)
    })
  })
})
