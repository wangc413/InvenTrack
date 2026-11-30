import { useState } from 'react'
import { Icon, toast } from '../components/UI'
import { fmt, fmtDate, summarize } from '../lib/calc'
import { nickOf, orderCustomerNames, unshipOrder, useDB, type DB, type Order } from '../lib/store'
import { Viewer3D } from './Load'

type RangeMode = 'today' | '7d' | 'month' | 'all' | 'day'

/** 本地日期 YYYY-MM-DD（不用 toISOString，避免 UTC 时区把车算到隔壁那天） */
function localDay(ts: number) {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 发车时间：取出库流水最早那条的时间；老单据没流水就回退建单时间 */
function shipAt(db: DB, o: Order): number {
  const outs = db.moves.filter((m) => m.ref === o.no && m.type === 'out' && !m.voided)
  return outs.length > 0 ? Math.min(...outs.map((m) => m.at)) : o.createdAt
}

function dayLabel(day: string) {
  const [y, m, d] = day.split('-').map(Number)
  const wd = ['日', '一', '二', '三', '四', '五', '六'][new Date(y, m - 1, d).getDay()]
  const isToday = day === localDay(Date.now())
  return `${m}月${d}日 · 周${wd}${isToday ? ' · 今天' : ''}`
}

export default function Records() {
  const db = useDB()
  const shipped = db.orders.filter((o) => o.status === 'shipped')
  const drafts = db.orders.filter((o) => o.status === 'draft')
  const [openId, setOpenId] = useState<string | null>(null)
  const open = shipped.find((o) => o.id === openId) ?? null

  const [mode, setMode] = useState<RangeMode>('all')
  const [pickedDay, setPickedDay] = useState('')
  const [calOpen, setCalOpen] = useState(false)
  const [calYM, setCalYM] = useState(() => {
    const d = new Date()
    return { y: d.getFullYear(), m: d.getMonth() + 1 }
  })

  const todayStr = localDay(Date.now())
  const monthPrefix = todayStr.slice(0, 7)
  const range7 = new Set(
    Array.from({ length: 7 }, (_, i) => {
      const d = new Date()
      d.setDate(d.getDate() - i)
      return localDay(d.getTime())
    }),
  )

  /** 每趟车归到哪天 + 每天发了几车（给统计卡和日历标记用） */
  const shippedDays = shipped.map((o) => ({ o, day: localDay(shipAt(db, o)) }))
  const dayCarCount = new Map<string, number>()
  for (const { day } of shippedDays) dayCarCount.set(day, (dayCarCount.get(day) ?? 0) + 1)

  const inRange = ({ day }: { day: string }) => {
    switch (mode) {
      case 'today':
        return day === todayStr
      case '7d':
        return range7.has(day)
      case 'month':
        return day.startsWith(monthPrefix)
      case 'day':
        return day === pickedDay
      default:
        return true
    }
  }
  const filtered = shippedDays.filter(inRange)

  // 统计卡：车 / 板 / 箱，跟着筛选联动
  const statCars = filtered.length
  const statPallets = filtered.reduce((s, { o }) => s + o.pallets.length, 0)
  const statBoxes = filtered.reduce((s, { o }) => s + summarize(db, o).totalBoxes, 0)

  // 按天分组，最新一天在前
  const groups: { day: string; orders: Order[]; boxes: number }[] = []
  const byDay = new Map<string, Order[]>()
  for (const { o, day } of filtered) {
    if (!byDay.has(day)) byDay.set(day, [])
    byDay.get(day)!.push(o)
  }
  for (const [day, orders] of [...byDay].sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
    const boxes = orders.reduce((s, o) => s + summarize(db, o).totalBoxes, 0)
    groups.push({ day, orders, boxes })
  }

  const modeLabel: Record<RangeMode, string> = {
    today: '今天',
    '7d': '近 7 天',
    month: '本月',
    all: '全部',
    day: pickedDay ? dayLabel(pickedDay) : '全部',
  }

  const openCalendar = () => {
    const base = mode === 'day' && pickedDay ? pickedDay : todayStr
    const [y, m] = base.split('-').map(Number)
    setCalYM({ y, m })
    setCalOpen(true)
  }

  const pickFromCalendar = (day: string) => {
    setPickedDay(day)
    setMode('day')
    setCalOpen(false)
  }

  /** 日历格子：周一开头，空格补位 */
  const calCells = (() => {
    const first = new Date(calYM.y, calYM.m - 1, 1)
    const lead = (first.getDay() + 6) % 7
    const total = new Date(calYM.y, calYM.m, 0).getDate()
    return [
      ...Array.from({ length: lead }, () => null),
      ...Array.from({ length: total }, (_, i) => i + 1),
    ] as (number | null)[]
  })()

  const shiftMonth = (delta: number) => {
    const d = new Date(calYM.y, calYM.m - 1 + delta, 1)
    setCalYM({ y: d.getFullYear(), m: d.getMonth() + 1 })
  }

  /** 发车人：从该单的出库流水里取操作人快照（历史单无记录则显示「历史数据」） */
  const shipperOf = (no: string) =>
    db.moves.find((m) => m.ref === no && m.type === 'out' && m.actorName)?.actorName || '历史数据'

  const chips: { key: RangeMode; label: string }[] = [
    { key: 'today', label: '今天' },
    { key: '7d', label: '近 7 天' },
    { key: 'month', label: '本月' },
    { key: 'all', label: '全部' },
  ]

  return (
    <>
      <div className="page">
        <header className="topbar">
          <h1>记录</h1>
          <p className="sub">
            已发 {shipped.length} 车 · 共 {shipped.reduce((s, o) => s + summarize(db, o).totalBoxes, 0)} 箱
          </p>
        </header>

        <div className="report-head">
          <span className="report-range">{modeLabel[mode]}</span>
          <button className="cal-trigger" onClick={openCalendar}>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="5" width="18" height="16" rx="2.5" />
              <path d="M7 3v4M17 3v4M3 10h18" />
            </svg>
            选日期
          </button>
        </div>

        <div className="range-chips">
          {chips.map((c) => (
            <button key={c.key} className={mode === c.key ? 'on' : ''} onClick={() => setMode(c.key)}>
              {c.label}
            </button>
          ))}
        </div>

        <div className="card card-pad report-stat">
          <div className="stat3">
            <div>
              <b>{statCars}</b>
              <span>车</span>
            </div>
            <div>
              <b>{statPallets}</b>
              <span>板</span>
            </div>
            <div>
              <b>{fmt(statBoxes)}</b>
              <span>箱</span>
            </div>
          </div>
        </div>

        {shipped.length === 0 && drafts.length === 0 && (
          <div className="card card-pad" style={{ marginTop: 12 }}>
            <div className="empty-state">
              <div className="es-icon">
                <Icon name="records" size={38} />
              </div>
              <div className="es-title">还没有发过车</div>
              <div className="es-body">在「装车」建一趟车并发出去，这里会留下记录</div>
            </div>
          </div>
        )}

        {drafts.length > 0 && (
          <div className="notice-inline" style={{ marginTop: 12 }}>
            <Icon name="records" size={16} />
            有 {drafts.length} 趟车还没发车，去「装车」继续
          </div>
        )}

        {shipped.length > 0 && filtered.length === 0 && (
          <div className="empty" style={{ padding: '32px 8px' }}>
            这个时间范围没有发车记录。
            <br />
            点「全部」看所有车，或换个日期。
          </div>
        )}

        {groups.map((g) => (
          <section key={g.day} className="day-group">
            <div className="day-head">
              <span>{dayLabel(g.day)}</span>
              <span className="day-sum">
                {g.orders.length} 车 · {g.orders.reduce((s, o) => s + o.pallets.length, 0)} 板 · {fmt(g.boxes)} 箱
              </span>
            </div>
            {g.orders.map((o) => {
              const sum = summarize(db, o)
              const customerName = orderCustomerNames(db, o)
              return (
                <button key={o.id} className="card card-pad rec-card" onClick={() => setOpenId(o.id)}>
                  <div className="rec-head">
                    <span className="rec-dest">{o.destination}</span>
                    <span className="rec-time">{fmtDate(g.day)} · {shipperOf(o.no)}</span>
                  </div>
                  <div className="rec-meta">
                    <span className="chip-mini">{customerName}</span>
                    <span>{sum.totalPallets} 板</span>
                    <span>{sum.totalBoxes} 箱</span>
                    <span>{fmt(sum.totalVolume, 2)} m³</span>
                  </div>
                  <div className="rec-lines">
                    {sum.lines.slice(0, 3).map((l) => (
                      <span key={`${l.sku.id}-${l.prodDate}`}>
                        {nickOf(l.sku)}
                        <em>{fmtDate(l.prodDate)}</em>
                      </span>
                    ))}
                    {sum.lines.length > 3 && <span className="more">+{sum.lines.length - 3}</span>}
                  </div>
                </button>
              )
            })}
          </section>
        ))}

        <div style={{ height: 12 }} />
      </div>

      <Viewer3D
        open={open !== null}
        order={open}
        onClose={() => setOpenId(null)}
        actions={
          open && (
            <button
              className="btn"
              onClick={() => {
                if (!confirm('撤销发车？扣掉的库存会原路退回，单据变回未发车')) return
                unshipOrder(open.id)
                setOpenId(null)
                toast('已撤销，库存已回补')
              }}
            >
              撤销发车 · 库存回补
            </button>
          )
        }
      />

      {calOpen && (
        <div className="cal-mask" onClick={() => setCalOpen(false)}>
          <div className="cal-pop" onClick={(e) => e.stopPropagation()}>
            <div className="cal-head">
              <button onClick={() => shiftMonth(-1)} aria-label="上个月">‹</button>
              <b>{calYM.y} 年 {calYM.m} 月</b>
              <button onClick={() => shiftMonth(1)} aria-label="下个月">›</button>
              <button className="cal-close" onClick={() => setCalOpen(false)} aria-label="关闭">✕</button>
            </div>
            <div className="cal-grid cal-week">
              {['一', '二', '三', '四', '五', '六', '日'].map((w) => (
                <span key={w}>{w}</span>
              ))}
            </div>
            <div className="cal-grid">
              {calCells.map((n, i) => {
                if (n === null) return <span key={`e${i}`} />
                const day = `${calYM.y}-${String(calYM.m).padStart(2, '0')}-${String(n).padStart(2, '0')}`
                const cars = dayCarCount.get(day) ?? 0
                const isPicked = mode === 'day' && pickedDay === day
                const isToday = day === todayStr
                return (
                  <button
                    key={day}
                    className={`cal-cell${isPicked ? ' picked' : ''}${isToday ? ' today' : ''}`}
                    onClick={() => pickFromCalendar(day)}
                  >
                    <span className="cal-num">{n}</span>
                    {cars > 0 && <span className="cal-cars">{cars}车</span>}
                  </button>
                )
              })}
            </div>
            <div className="cal-foot">
              <span>标「N车」的日子有发车，点一下看当天</span>
              <button onClick={() => pickFromCalendar(todayStr)}>回到今天</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
