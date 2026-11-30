import { useEffect, useMemo, useRef, useState } from 'react'
import TruckLoad3D from '../components/TruckLoad3D'
import { Icon, toast } from '../components/UI'
import { fmt } from '../lib/calc'
import {
  autoOrder,
  boxesOfPlan,
  loadTruckPresets,
  saveTruckPreset,
  skusOfBoxes,
  solveLoad,
  type LoadMode,
  type LoadSolution,
} from '../lib/loadSolver'
import { updateOrder, useDB, type Order } from '../lib/store'

const MODES: { key: LoadMode; label: string; hint: string }[] = [
  { key: 'unload', label: '按卸货方', hint: '先卸的靠门，自动排到最后装' },
  { key: 'weight', label: '按重量', hint: '重的品排前面铺底' },
  { key: 'manual', label: '我来排', hint: '从车尾往里数：第 1 行最先装、放最里面' },
]

/** 毫米 → 米字符串（两位小数） */
const m = (mm: number) => (Number(mm || 0) / 1000).toFixed(2)
/** 公斤 → 吨字符串（两位小数） */
const t = (kg: number) => (Number(kg || 0) / 1000).toFixed(2)
/** 米字符串 → 毫米 */
const toMm = (s: string) => Math.round(Number(s) * 1000)
/** 吨字符串 → 公斤 */
const toKg = (s: string) => Math.round(Number(s) * 1000)

/**
 * 智能装车：嵌在车次详情页顶部。
 * 货物直接取「要货计划」（车次一建好就有），尺寸/顺序折叠为辅助项，
 * 数据齐了自动算整车方案，多节点只是回看，不用一步步操作。
 */
export default function SmartLoad({ order }: { order: Order }) {
  const db = useDB()
  const presets = useMemo(
    () => [...db.trucks.map((x) => ({ name: x.name, L: x.L, W: x.W, H: x.H, maxWeight: x.maxWeight })), ...loadTruckPresets()],
    [db.trucks],
  )
  const first = presets[0]
  const [truckName, setTruckName] = useState(first?.name ?? '')
  // 车厢尺寸是必填项：初始为空，用户填好（或选车型）才出方案
  const [L, setL] = useState('')
  const [W, setW] = useState('')
  const [H, setH] = useState('')
  const [weightT, setWeightT] = useState('')

  const [mode, setMode] = useState<LoadMode>('unload')
  const boxes = useMemo(() => boxesOfPlan(db, order), [db, order])
  const groups = useMemo(() => skusOfBoxes(boxes), [boxes])
  const [manual, setManual] = useState<string[]>(() => {
    const saved = order.loadOrder ?? []
    const base = saved.length > 0 ? saved : autoOrder(order, boxes, 'unload')
    const known = new Set(groups.map((g) => g.skuId))
    return [...base.filter((id) => known.has(id)), ...groups.map((g) => g.skuId).filter((id) => !base.includes(id))]
  })
  const [dragId, setDragId] = useState<string | null>(null)
  const [orderOpen, setOrderOpen] = useState(false)

  const [solution, setSolution] = useState<LoadSolution | null>(null)
  const [stageIdx, setStageIdx] = useState(0)
  const calcTimer = useRef<number | null>(null)

  const applyPreset = (name: string) => {
    setTruckName(name)
    const p = presets.find((x) => x.name === name)
    if (!p) return
    setL(m(p.L)); setW(m(p.W)); setH(m(p.H)); setWeightT(t(p.maxWeight))
  }

  // 长宽高是否都已填好（必填项；载重可为空 = 不限重）
  const dimsReady = useMemo(() => {
    const nums = [Number(L), Number(W), Number(H)]
    return nums.every((n) => Number.isFinite(n) && n > 0)
  }, [L, W, H])

  const move = (id: string, delta: number) => {
    setManual((old) => {
      const i = old.indexOf(id)
      const j = i + delta
      if (i < 0 || j < 0 || j >= old.length) return old
      const next = [...old]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })
  }

  const dropOn = (target: string) => {
    if (!dragId || dragId === target) return
    setManual((old) => {
      const next = old.filter((x) => x !== dragId)
      next.splice(next.indexOf(target), 0, dragId)
      return next
    })
    setDragId(null)
  }

  const saveOrder = () => {
    updateOrder(order.id, { loadOrder: manual })
    toast('装货顺序已存到这趟车')
  }

  // 顺序 / 尺寸 / 车型一变就自动重算（防抖 350ms），不再需要点按钮
  useEffect(() => {
    if (calcTimer.current !== null) window.clearTimeout(calcTimer.current)
    calcTimer.current = window.setTimeout(() => {
      const Lm = Number(L), Wm = Number(W), Hm = Number(H)
      if (![Lm, Wm, Hm].every((n) => Number.isFinite(n) && n > 0) || boxes.length === 0) {
        setSolution(null)
        return
      }
      const maxW = Number(weightT)
      try {
        const r = solveLoad(
          db, order,
          { L: toMm(L), W: toMm(W), H: toMm(H), maxWeight: Number.isFinite(maxW) && maxW > 0 ? toKg(weightT) : 0 },
          { mode, manualOrder: mode === 'manual' ? manual : undefined },
        )
        setSolution(r)
        setStageIdx(Math.max(0, r.stages.length - 1)) // 默认看「全部装完」
      } catch (e) {
        console.error('[智能装车] 计算失败', e)
        setSolution(null)
      }
    }, 350)
    return () => { if (calcTimer.current !== null) window.clearTimeout(calcTimer.current) }
  }, [db, order, L, W, H, weightT, mode, manual, boxes])

  const stage = solution && solution.stages.length > 0
    ? solution.stages[Math.min(stageIdx, solution.stages.length - 1)]
    : null
  const viewPlaced = stage ? stage.placed : solution?.placed ?? []
  const viewLines = stage ? stage.lines : solution?.lines ?? []

  // 没有要货计划：给一句提示，其余隐藏
  if (boxes.length === 0) {
    return (
      <div className="card card-pad smart-embed">
        <div className="sl-sec-title">智能装车 <em>按要货计划自动装好整车</em></div>
        <div className="sl-no-plan">
          <Icon name="info" size={16} />
          这趟车还没填要货计划。先在下面「本趟要货计划」里选品、填件数，装车方案会自动出。
        </div>
      </div>
    )
  }

  return (
    <div className="card card-pad smart-embed">
      <div className="sl-embed-head">
        <div className="sl-sec-title">智能装车 <em>填好车厢尺寸，整车自动装好 · 节点回看</em></div>
      </div>

      {/* 车厢尺寸：必填，常驻显示。填好长宽高才出整车方案 */}
      <div className="sl-sub-card">
        <div className="sl-sec-title">车厢内尺寸 <em>必填 · 量里面净尺寸，从车尾往里装</em></div>
        {presets.length > 0 && (
          <div className="chips" style={{ marginBottom: 10 }}>
            {presets.slice(0, 6).map((p) => (
              <button key={p.name} className={`chip ${truckName === p.name ? 'on' : ''}`} onClick={() => applyPreset(p.name)}>
                {p.name}
              </button>
            ))}
          </div>
        )}
        <div className="sl-dims">
          <label>长 <input className="input" type="number" step="0.01" inputMode="decimal" placeholder="如 4.20" value={L} onChange={(e) => setL(e.target.value)} /><em>米</em></label>
          <label>宽 <input className="input" type="number" step="0.01" inputMode="decimal" placeholder="如 1.90" value={W} onChange={(e) => setW(e.target.value)} /><em>米</em></label>
          <label>高 <input className="input" type="number" step="0.01" inputMode="decimal" placeholder="如 1.90" value={H} onChange={(e) => setH(e.target.value)} /><em>米</em></label>
          <label>载重 <input className="input" type="number" step="0.01" inputMode="decimal" placeholder="选填" value={weightT} onChange={(e) => setWeightT(e.target.value)} /><em>吨</em></label>
        </div>
        <button
          className="link-btn"
          style={{ marginTop: 8 }}
          onClick={() => {
            const name = truckName.trim() || '自定义车型'
            saveTruckPreset({ name, L: toMm(L), W: toMm(W), H: toMm(H), maxWeight: toKg(weightT || '0') })
            toast(`已记住「${name}」的尺寸`)
          }}
        >
          把这套尺寸存成车型
        </button>
      </div>

      {/* 装货顺序：可折叠的辅助项 */}
      <div className="sl-embed-head" style={{ marginTop: 12 }}>
        <button className="link-btn sl-setting-toggle" onClick={() => setOrderOpen((v) => !v)}>
          {orderOpen ? '收起顺序设置' : '装货顺序设置'} <Icon name={orderOpen ? 'back' : 'scan'} size={13} />
        </button>
      </div>

      {orderOpen && (
        <div className="sl-settings">
          <div className="sl-sub-card">
            <div className="sl-sec-title">装货顺序 <em>从上到下：先装 → 后装（车头里 → 车尾门）</em></div>
            <div className="sl-modes">
              {MODES.map((md) => (
                <button key={md.key} className={`chip ${mode === md.key ? 'on' : ''}`} onClick={() => setMode(md.key)}>
                  {md.label}
                </button>
              ))}
            </div>
            <div className="sl-mode-hint">{MODES.find((md) => md.key === mode)?.hint}</div>

            {mode === 'manual' ? (
              <>
                <div className="sl-order">
                  {manual.map((id, i) => {
                    const g = groups.find((x) => x.skuId === id)
                    if (!g) return null
                    return (
                      <div
                        key={id}
                        className={`sl-order-row ${dragId === id ? 'dragging' : ''}`}
                        draggable
                        onDragStart={() => setDragId(id)}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={() => dropOn(id)}
                        onDragEnd={() => setDragId(null)}
                      >
                        <span className="sl-grip">⋮⋮</span>
                        <span className="sl-order-no">{i + 1}</span>
                        <span className="sl-order-name">{g.name}</span>
                        <em className="sl-order-cust">{g.customerName}</em>
                        <em className="sl-order-boxes">{g.boxes} 件</em>
                        <span className="sl-order-ops">
                          <button onClick={() => move(id, -1)} disabled={i === 0} aria-label="往前">↑</button>
                          <button onClick={() => move(id, 1)} disabled={i === manual.length - 1} aria-label="往后">↓</button>
                        </span>
                      </div>
                    )
                  })}
                </div>
                <button className="link-btn" style={{ marginTop: 8 }} onClick={saveOrder}>保存这个顺序到车次</button>
              </>
            ) : (
              <div className="sl-auto-preview">
                {autoOrder(order, boxes, mode === 'weight' ? 'weight' : 'unload')
                  .map((id) => groups.find((g) => g.skuId === id))
                  .filter(Boolean)
                  .map((g, i) => (
                    <span className="sl-auto-item" key={g!.skuId}>
                      <b>{i + 1}</b> {g!.name}<em>{g!.boxes}</em>
                    </span>
                  ))}
              </div>
            )}
          </div>
        </div>
      )}

      {!solution && (
        <div className="sl-calc-note">
          {dimsReady ? '正在按要货计划自动装车…' : '请先填好车厢内尺寸（长 / 宽 / 高），装车方案会自动出。'}
        </div>
      )}

      {solution && (
        <>
          {/* 时间节点：装完第 k 个品就有一个状态，默认停在「全部装完」 */}
          {solution.stages.length > 0 && (
            <div className="sl-stages">
              <div className="sl-sec-title">装车进度 <em>点节点看装到那一刻的样子</em></div>
              <div className="sl-stage-track">
                {solution.stages.map((s, i) => (
                  <button
                    key={s.index}
                    className={`sl-stage ${i === stageIdx ? 'on' : ''}`}
                    onClick={() => setStageIdx(i)}
                  >
                    <span className="sl-stage-no">{i + 1}</span>
                    <span className="sl-stage-body">
                      <b>{s.name}</b>
                      <em>{s.final ? '全部装完' : s.kind === 'row' ? `贴地第一行 · 累计 ${s.cumulative} 件` : s.kind === 'face' ? `贴车头第一面 · 累计 ${s.cumulative} 件` : `装完 · 累计 ${s.cumulative} 件`}</em>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="sl-result-head">
            <b>{stage ? `节点 ${stage.index} · ${stage.name}` : '装车方案'}</b>
            <span>
              {(stage ? stage.cumulative : solution.packedBoxes)} / {solution.totalBoxes} 件 ·
              装满 {fmt((stage ? stage.usage : solution.usage) * 100, 1)}%
            </span>
          </div>

          <div className="stat-cards">
            <div><b>{stage ? stage.cumulative : solution.packedBoxes}</b><span>已装件数</span></div>
            <div><b>{fmt((stage ? stage.usage : solution.usage) * 100, 1)}%</b><span>容积占用</span></div>
            <div><b>{fmt((stage ? stage.totalWeight : solution.totalWeight) / 1000, 2)}</b><span>吨</span></div>
          </div>

          <div className="card sl-3d-card">
            <TruckLoad3D solution={{ ...solution, placed: viewPlaced }} />
            <div className="sl-3d-tip">蓝色那头是车头（先装的在里）· 拖动旋转 · 双指缩放</div>
          </div>

          {stageIdx === solution.stages.length - 1 && solution.warnings.length > 0 && (
            <div className="sl-warnings">
              {solution.warnings.map((w, i) => (
                <div className="sl-warning" key={i}>
                  <span className="sl-warning-mark">!</span> {w}
                </div>
              ))}
            </div>
          )}

          <div className="sl-sub-card">
            <div className="sl-sec-title">装车清单 <em>{stage ? `到节点 ${stage.index} 为止` : '从车头里到车尾门'}</em></div>
            {viewLines.map((l, i) => (
              <div className="sl-line" key={l.skuId}>
                <span className="sl-line-no">{i + 1}</span>
                <span className="sl-line-main">
                  <b>{l.name}</b>
                  <em>{l.customerName} · {l.prodDate ? l.prodDate.slice(5) : '—'} · 约 {fmt(l.weight / 1000, 2)} 吨</em>
                </span>
                <span className="sl-line-boxes">{l.boxes} 件</span>
              </div>
            ))}
            <div className="sl-line-total">合计 {viewLines.reduce((s, l) => s + l.boxes, 0)} 件 · {viewLines.length} 个品</div>
          </div>
        </>
      )}
    </div>
  )
}
