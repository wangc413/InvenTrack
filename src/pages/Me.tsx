import { useEffect, useRef, useState } from 'react'
import { importInbound, useDB } from '../lib/store'
import { fmtDate } from '../lib/calc'
import { Icon, toast } from '../components/UI'
import { buildShipLines, exportLoadingRecord, exportOutboundLedger, parseWorkbook, toInboundRows, type ShipLine } from '../lib/xlsx'
import { CatalogBody } from './Catalog'

type LedgerKey = 'out' | 'load' | 'inbound'

export default function Me({ catalogFocus = 0 }: { catalogFocus?: number }) {
  const db = useDB()
  const xlsxRef = useRef<HTMLInputElement>(null)
  /** 当前打开的表页面，null 表示在数据首页列表 */
  const [view, setView] = useState<LedgerKey | null>(null)
  /** 「台账」分组是否展开 */
  const [ledgerOpen, setLedgerOpen] = useState(false)
  /** 「档案」分组是否展开，默认收起 */
  const [catalogOpen, setCatalogOpen] = useState(false)
  /** 深链 ?tab=catalog 进来时自动展开档案并滚过去 */
  const catalogRef = useRef<HTMLDivElement>(null)
  const [importing, setImporting] = useState(false)

  // 老链接 ?tab=catalog 进来：展开档案
  useEffect(() => {
    if (!catalogFocus) return
    setCatalogOpen(true)
    const t = window.setTimeout(() => {
      catalogRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 60)
    return () => window.clearTimeout(t)
  }, [catalogFocus])

  const importXlsx = async (file: File) => {
    setImporting(true)
    try {
      const buf = await file.arrayBuffer()
      const parsed = await parseWorkbook(buf)
      const rows = toInboundRows(parsed.kind, parsed.rows)
      if (rows.length === 0) {
        toast('没读到有效数据，请确认表里有「品名 + 生产日期 + 数量」这几列')
        return
      }
      const kindLabel = parsed.kind === 'inbound' ? '入库登记表' : parsed.kind === 'outbound' ? '出库台账' : '装车记录'
      if (parsed.kind !== 'inbound') {
        if (!confirm(`识别为「${kindLabel}」，将按「件=箱」把 ${rows.length} 行加入库存。继续？`)) return
      } else {
        if (!confirm(`识别为「${kindLabel}」，将把 ${rows.length} 行加入库存。继续？`)) return
      }
      const r = importInbound(
        rows.map((x) => ({ name: x.name, spec: x.spec, qty: x.qty, prodDate: x.prodDate, date: x.date })),
        { fileName: file.name },
      )
      toast(`已入库 ${r.added} 行${r.skusCreated > 0 ? `，新建 ${r.skusCreated} 个品项` : ''}${r.skipped > 0 ? `，跳过 ${r.skipped} 行` : ''}`)
    } catch {
      toast('解析失败，请确认是 .xlsx 文件')
    } finally {
      setImporting(false)
    }
  }

  // —— 台账数据：从已发货订单派生 ——
  const shipLines: ShipLine[] = buildShipLines(db as unknown as Parameters<typeof buildShipLines>[0])
  const outAgg = (() => {
    const agg = new Map<string, ShipLine & { total: number }>()
    for (const l of shipLines) {
      const key = `${l.date}|${l.product}|${l.prodDate}`
      const e = agg.get(key)
      if (e) {
        e.total += l.boxes
        e.before = l.before
        e.after = l.after
      } else {
        agg.set(key, { ...l, total: l.boxes })
      }
    }
    return [...agg.values()]
  })()

  const dateStr = new Date().toISOString().slice(0, 10)

  // —— 子页面视图 ——
  if (view === 'out') {
    return (
      <>
        <header className="topbar back-mode">
          <button className="icon-btn" onClick={() => setView(null)} aria-label="返回">
            <Icon name="back" size={20} />
          </button>
          <div style={{ flex: 1 }}>
            <h1>出库台账</h1>
            <div className="sub">按品名 + 生产日期累计出库</div>
          </div>
          <button
            className="topbar-export"
            onClick={() => exportOutboundLedger(shipLines, `出库台账-${dateStr}.xlsx`)}
            disabled={shipLines.length === 0}
            aria-label="导出"
          >
            <Icon name="export" size={18} />
            导出
          </button>
        </header>
        <main className="page">
          {shipLines.length === 0 ? (
            <div className="empty" style={{ padding: '32px 8px' }}>
              还没有已发车的记录。
              <br />
              装车页「确认发车」后，这里会自动生成台账。
            </div>
          ) : (
            <div className="ledger-table ledger-table-page">
              <table>
                <thead>
                  <tr>
                    <th>发货日期</th>
                    <th>生产日期</th>
                    <th>品名</th>
                    <th>规格</th>
                    <th style={{ textAlign: 'right' }}>库存数量</th>
                    <th style={{ textAlign: 'right' }}>当日出库</th>
                    <th style={{ textAlign: 'right' }}>结存</th>
                    <th>备注</th>
                  </tr>
                </thead>
                <tbody>
                  {outAgg.map((e, i) => (
                    <tr key={i}>
                      <td>{fmtDate(e.date)}</td>
                      <td>{fmtDate(e.prodDate)}</td>
                      <td>{e.product}</td>
                      <td>{e.spec}</td>
                      <td style={{ textAlign: 'right' }}>{e.before}</td>
                      <td style={{ textAlign: 'right' }}>{e.total}</td>
                      <td style={{ textAlign: 'right' }}>{e.after}</td>
                      <td></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </main>
      </>
    )
  }

  if (view === 'load') {
    return (
      <>
        <header className="topbar back-mode">
          <button className="icon-btn" onClick={() => setView(null)} aria-label="返回">
            <Icon name="back" size={20} />
          </button>
          <div style={{ flex: 1 }}>
            <h1>装车记录</h1>
            <div className="sub">每车装了什么、装了多少</div>
          </div>
          <button
            className="topbar-export"
            onClick={() => exportLoadingRecord(shipLines, `装车记录-${dateStr}.xlsx`)}
            disabled={shipLines.length === 0}
            aria-label="导出"
          >
            <Icon name="export" size={18} />
            导出
          </button>
        </header>
        <main className="page">
          {shipLines.length === 0 ? (
            <div className="empty" style={{ padding: '32px 8px' }}>
              还没有已发车的记录。
              <br />
              装车页「确认发车」后，这里会自动生成装车记录。
            </div>
          ) : (
            <div className="ledger-table ledger-table-page">
              <table>
                <thead>
                  <tr>
                    <th>日期</th>
                    <th>客户名称</th>
                    <th>产品名称</th>
                    <th>规格</th>
                    <th>生产日期</th>
                    <th style={{ textAlign: 'right' }}>装车数量</th>
                    <th>销售电话</th>
                    <th>车辆卫生情况</th>
                    <th>保质期</th>
                    <th>车牌号</th>
                    <th>装车温度</th>
                  </tr>
                </thead>
                <tbody>
                  {shipLines.map((e, i) => (
                    <tr key={i}>
                      <td>{fmtDate(e.date)}</td>
                      <td>{e.customer}</td>
                      <td>{e.product}</td>
                      <td>{e.spec}</td>
                      <td>{fmtDate(e.prodDate)}</td>
                      <td style={{ textAlign: 'right' }}>{e.boxes}</td>
                      <td></td>
                      <td></td>
                      <td></td>
                      <td></td>
                      <td></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </main>
      </>
    )
  }

  if (view === 'inbound') {
    return (
      <>
        <header className="topbar back-mode">
          <button className="icon-btn" onClick={() => setView(null)} aria-label="返回">
            <Icon name="back" size={20} />
          </button>
          <div style={{ flex: 1 }}>
            <h1>入库登记表</h1>
            <div className="sub">上传 Excel 写入库存</div>
          </div>
        </header>
        <main className="page">
          <div className="card">
            <div className="row" onClick={() => !importing && xlsxRef.current?.click()}>
              <div className="grow">
                <div className="name">{importing ? '正在解析…' : '上传 Excel 文件'}</div>
                <div className="meta">支持「入库登记表 / 出库台账 / 装车记录」，按品名匹配，没有就自动新建</div>
              </div>
              <Icon name="upload" size={20} className="row-arrow" />
            </div>
          </div>
          <div className="ledger-hint">导入后，库存会按「品名 + 生产日期」累加，并记一条入库流水</div>

          <div className="upload-guide">
            <div className="guide-title">微信里的文件怎么传进来？</div>
            <div className="guide-step">
              <span className="guide-num">1</span>
              <span>在微信里点开那个 Excel 文件</span>
            </div>
            <div className="guide-step">
              <span className="guide-num">2</span>
              <span>右上角「…」→「用其他应用打开」</span>
            </div>
            <div className="guide-step">
              <span className="guide-num">3</span>
              <span>iPhone 选「存储到文件」；安卓选「保存到手机」</span>
            </div>
            <div className="guide-step">
              <span className="guide-num">4</span>
              <span>回到这里点「上传」，在文件里找到它即可</span>
            </div>
          </div>

          <input
            ref={xlsxRef}
            type="file"
            accept=".xlsx,.xls"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) importXlsx(f)
              e.target.value = ''
            }}
          />

          <div className="sec-title">已录入记录</div>
          {db.inboundRecords.length === 0 ? (
            <div className="empty" style={{ padding: '24px 8px' }}>
              还没有录入过登记表。
              <br />
              上传后会自动留档在这里。
            </div>
          ) : (
            <div className="card">
              {db.inboundRecords.map((rec) => (
                <div className="row" key={rec.id}>
                  <div className="grow">
                    <div className="name">{rec.fileName}</div>
                    <div className="meta">
                      {new Date(rec.at).toLocaleString('zh-CN')} · {rec.rows} 行
                      {rec.skusCreated > 0 ? ` · 新建 ${rec.skusCreated} 品项` : ''}
                    </div>
                  </div>
                  <span className="tag">{rec.rows} 行</span>
                </div>
              ))}
            </div>
          )}
        </main>
      </>
    )
  }

  return (
    <>
      <header className="topbar">
        <div style={{ flex: 1 }}>
          <h1>数据</h1>
          <div className="sub">台账 · 档案</div>
        </div>
      </header>

      <main className="page">
        {/* —— 台账（点击标题下拉展开子表列表）—— */}
        <button className="group-toggle" onClick={() => setLedgerOpen((v) => !v)}>
          <span className="group-title">台账</span>
          <Icon name="chevron" size={18} className={`group-arrow ${ledgerOpen ? 'open' : ''}`} />
        </button>
        {ledgerOpen && (
          <div className="card">
            <div className="row" onClick={() => setView('out')}>
              <div className="grow">
                <div className="name">出库台账</div>
                <div className="meta">按品名 + 生产日期累计出库</div>
              </div>
              <span className="tag">{outAgg.length > 0 ? `${outAgg.length} 项` : '暂无'}</span>
            </div>
            <div className="row" onClick={() => setView('load')}>
              <div className="grow">
                <div className="name">装车记录</div>
                <div className="meta">每车装了什么、装了多少</div>
              </div>
              <span className="tag">{shipLines.length > 0 ? `${shipLines.length} 条` : '暂无'}</span>
            </div>
            <div className="row" onClick={() => setView('inbound')}>
              <div className="grow">
                <div className="name">入库登记表</div>
                <div className="meta">上传 Excel 写入库存</div>
              </div>
              <span className="tag">{db.inboundRecords.length > 0 ? `${db.inboundRecords.length} 份` : '暂无'}</span>
            </div>
          </div>
        )}

        {/* —— 档案（可折叠，默认收起；老链接 ?tab=catalog 自动展开）—— */}
        <div ref={catalogRef} className="member-anchor">
          <button className="group-toggle" onClick={() => setCatalogOpen((v) => !v)}>
            <span className="group-title">档案</span>
            <Icon name="chevron" size={18} className={`group-arrow ${catalogOpen ? 'open' : ''}`} />
          </button>
          {catalogOpen && <CatalogBody />}
        </div>
      </main>
    </>
  )
}
