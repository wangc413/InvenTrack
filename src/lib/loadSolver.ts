import { getDimension, ALL_ROTATIONS, type Item3D, type PackedItem3D } from 'binpackingjs/3d'
import { palletBoxes, type DB, type Order, type Sku, type Truck } from './store'

/**
 * 智能装车 · 本地装箱求解
 *
 * 设计要点（都跟用户确认过）：
 * - 货物从车次的「要货计划」展开成单箱（每个品几件，车次一建好就有），
 *   箱规取 sku.boxL/boxW/boxH（毫米）；不依赖装板。
 * - 码法（用户定稿）：货物从车头最里（x=0）沿车长一面一面往外推；
 *   每一面「贴地铺满第一层 → 再往上叠下一层」从下往上堆，绝不穿模、绝不浮空；
 *   第一面的最底层第一层用 ①→②→③→④ 朝向优先级尽可能铺满；
 *   一个品没装完不换品；品装完后接着前一个品没铺满的地方往上/往旁铺，不另开墙。
 * - 朝向 ABC：箱子三面按面积 A 最大、B 中、C 最小；四朝向见 orientationsOf()。
 * - 只输出重心/偏载提示，不替用户做安全决定。
 * - 纯本地计算，不调用云端。
 */

type IBin = { name: string; width: number; height: number; depth: number; maxWeight: number }

/**
 * 把 Item3D 的三条边按面积定名：A 最大面、B 中面、C 最小面。
 * 设 a>=b>=c（长/中/短三条边），则 A=a·b、B=a·c、C=b·c。
 * 用户定义的四种朝向（底面 / 占车厢宽度 / 高度），推成 item 坐标：
 *   item.width→车长X, item.height→高Y, item.depth→车宽Z
 *   ① A底、B前后、C左右 → 底面A(a·b)水平 → X占b, Z占a, Y高c
 *   ② A底、C前后、B左右 → 底面A(a·b)水平 → X占a, Z占b, Y高c
 *   ③ B底、C前后、A左右 → 底面B(a·c)水平 → X占a, Z占c, Y高b
 *   ④ C底、B前后、A左右 → 底面C(b·c)水平 → X占b, Z占c, Y高a
 * 返回 [X厚, Y高, Z宽]。
 */
function orientations(item: Item3D): [number, number, number][] {
  const e = [item.width, item.height, item.depth].sort((x, y) => y - x)
  const [a, b, c] = e
  return [
    [b, c, a], // ① A底：最矮、占宽最大（a）
    [a, c, b], // ② A底：最矮、占宽中（b）
    [a, b, c], // ③ B底：高度中（b）、占宽小（c）
    [b, a, c], // ④ C底：最高（a）、占宽小（c）
  ]
}

/** 给定旋转后的三围，找回库里的 rotationType（仅给 3D 贴图用，视图本身不依赖） */
function rotationTypeOf(item: Item3D, dim: [number, number, number]): number {
  for (const r of ALL_ROTATIONS) {
    const d = getDimension(item.width, item.height, item.depth, r)
    if (d[0] === dim[0] && d[1] === dim[1] && d[2] === dim[2]) return r
  }
  return 0
}

/** 装箱结果附带的两个分界索引（用于生成最前面的两个时间节点） */
export type PackMarks = {
  /** 第一面最底层第一行铺完时的已装箱数（第一个 y>0 的箱出现前那一刻） */
  firstRowEnd: number
  /** 第一面（贴车头 x=0 那片）铺好时的已装箱数（第一个 x>0 的箱出现前那一刻） */
  firstFaceEnd: number
}

/**
 * 每箱一墙 · 贴边找空位装车（按物理现实定稿）：
 * - 货物从车头最里（x=0）开始，先里后外一个方向推进；
 * - 每个新箱在「已放箱子的边缘」上找能放得下、不越界、不悬空的空位：
 *   贴着已放好的货往上摞、往旁边补、往里顶都行——每个箱子的边缘都是「墙」，不设僵硬竖直空气墙；
 * - 候选点按「先里(x 小) → 先下(y 小，贴地) → 先边(z 小)」排序，
 *   同品连续输入自然堆在一起，换品后接着前一个品没装满的地方摞，不另开墙；
 * - 每箱按 ①→②→③→④ 朝向优先级挑能放下的方向。
 */
function packWalls(items: readonly Item3D[], bin: IBin): { packedBins: { items: readonly PackedItem3D[] }[]; unfitItems: Item3D[]; marks: PackMarks } {
  const packed: PackedItem3D[] = []
  const unfit: Item3D[] = []
  let weight = 0
  const L = bin.width
  const H = bin.height
  const W = bin.depth

  const marks: PackMarks = { firstRowEnd: 0, firstFaceEnd: 0 }

  for (const item of items) {
    if (weight + item.weight > bin.maxWeight) { unfit.push(item); continue }
    const orients = orientations(item)
    let placed: PackedItem3D | null = null

    // 候选放置点：车厢原点 + 每个已放箱的「右上后角」（x 末端 / 顶面 / z 末端）
    const points: [number, number, number][] = [[0, 0, 0]]
    for (const p of packed) {
      points.push([p.position[0] + p.dimension[0], p.position[1], p.position[2]]) // 沿车长往前推
      points.push([p.position[0], p.position[1] + p.dimension[1], p.position[2]]) // 顶面往上摞
      points.push([p.position[0], p.position[1], p.position[2] + p.dimension[2]]) // 沿车宽往旁补
    }
    // 去重 + 排序：更靠里(x 小) > 贴地(y 小) > 靠边(z 小)
    const uniq: [number, number, number][] = []
    const seen = new Set<string>()
    for (const [x, y, z] of points) {
      const key = `${x}|${y}|${z}`
      if (seen.has(key)) continue
      seen.add(key)
      uniq.push([x, y, z])
    }
    uniq.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])

    // 逐个候选点、逐个朝向试放：不越界 + 不与已放箱重叠 + 下方有支撑（贴地或落在箱顶）
    outer: for (const [px, py, pz] of uniq) {
      for (const dim of orients) {
        const [dx, dy, dz] = dim
        if (px + dx > L + 0.001 || py + dy > H + 0.001 || pz + dz > W + 0.001) continue
        // 下方必须有支撑：贴地，或落在某个已放箱的顶面上（不允许悬空）
        let supported = py <= 0.001
        if (!supported) {
          for (const q of packed) {
            const qx0 = q.position[0], qy0 = q.position[1], qz0 = q.position[2]
            const qx1 = qx0 + q.dimension[0], qy1 = qy0 + q.dimension[1], qz1 = qz0 + q.dimension[2]
            if (Math.abs(qy1 - py) <= 0.001
              && px < qx1 + 0.001 && px + dx > qx0 - 0.001
              && pz < qz1 + 0.001 && pz + dz > qz0 - 0.001) {
              supported = true
              break
            }
          }
        }
        if (!supported) continue
        // 不与已放箱重叠
        let overlap = false
        for (const q of packed) {
          const qx0 = q.position[0], qy0 = q.position[1], qz0 = q.position[2]
          const qx1 = qx0 + q.dimension[0], qy1 = qy0 + q.dimension[1], qz1 = qz0 + q.dimension[2]
          if (px < qx1 - 0.001 && px + dx > qx0 + 0.001
            && py < qy1 - 0.001 && py + dy > qy0 + 0.001
            && pz < qz1 - 0.001 && pz + dz > qz0 + 0.001) {
            overlap = true
            break
          }
        }
        if (overlap) continue
        placed = {
          name: item.name, width: item.width, height: item.height, depth: item.depth,
          weight: item.weight, position: [px, py, pz],
          dimension: [dx, dy, dz], rotationType: rotationTypeOf(item, dim), sourceItem: item,
        }
        break outer
      }
    }

    if (placed) {
      // 记录分界：第一个 y>0 的箱（开始往上摞）之前 = 第一行铺完；第一个 x>0 的箱（开始往外扩）之前 = 第一面铺好
      if (marks.firstRowEnd === 0 && packed.length > 0 && placed.position[1] > 0.001) {
        marks.firstRowEnd = packed.length
      }
      if (marks.firstFaceEnd === 0 && packed.length > 0 && placed.position[0] > 0.001) {
        marks.firstFaceEnd = packed.length
      }
      packed.push(placed)
      weight += item.weight
    } else {
      unfit.push(item)
    }
  }
  return { packedBins: [{ items: packed }], unfitItems: unfit, marks }
}

/** 排序来源 */
export type LoadMode = 'unload' | 'weight' | 'manual'

/** 一个待装的单箱（从板上展开） */
export type LoadBox = {
  /** 单箱唯一 id（板 id + 序号），库里塞进 item.name 用于回认 */
  id: string
  skuId: string
  sku: Sku
  prodDate: string
  customerId: string
  customerName: string
  weight: number
}

/** 一个已摆好的箱：position 取角点，dimension 取旋转后实际三围，全部毫米 */
export type PlacedBox = {
  box: LoadBox
  x: number
  y: number
  z: number
  dx: number
  dy: number
  dz: number
  /** 旋转类型（0~5），给 3D 视图贴图用 */
  rotation: number
}

/** 装车清单的一行 */
export type LoadLine = {
  skuId: string
  name: string
  customerName: string
  prodDate: string
  boxes: number
  /** 这批箱在车厢纵向的平均位置（毫米，0=最里） */
  avgX: number
  weight: number
}

/**
 * 一个「时间节点」快照：按装货顺序，装完第 k 个品之后的整车状态。
 * 节点 1 = 第一个品装完，最后一个节点 = 全部装完。
 * 每个节点自包含统计，切到哪个节点就渲染哪个节点的箱和清单，不用重算。
 */
export type LoadStage = {
  /** 第几个节点（1 起） */
  index: number
  /** 节点类型：'row'=第一面最底层第一行铺完、'face'=第一面铺好、'sku'=某品装完 */
  kind: 'row' | 'face' | 'sku'
  skuId: string
  /** 这个品的名称（row/face 节点为阶段名） */
  name: string
  customerName: string
  /** 本品件数 */
  boxes: number
  /** 累计已装箱数（含本品） */
  cumulative: number
  /** 到本节点为止已摆好的箱（切片，非拷贝坐标） */
  placed: PlacedBox[]
  /** 到本节点为止的清单 */
  lines: LoadLine[]
  usage: number
  totalWeight: number
  center: { x: number; y: number }
  lateral: number
  /** 本节点是否全部装完 */
  final: boolean
}

export type LoadSolution = {
  placed: PlacedBox[]
  /** 装不下的箱，按品聚合 */
  unfit: { skuId: string; name: string; boxes: number }[]
  truck: { L: number; W: number; H: number; maxWeight: number }
  /** 已装箱数 / 总箱数 */
  totalBoxes: number
  packedBoxes: number
  /** 体积利用率 0~1 */
  usage: number
  totalWeight: number
  /** 货物重心（毫米，相对车厢左下后角） */
  center: { x: number; y: number }
  /** 左右偏载（毫米，正=偏右） */
  lateral: number
  /** 实际采用的品顺序（skuId） */
  order: string[]
  lines: LoadLine[]
  warnings: string[]
  /** 按品分期的快照（节点 1 = 第一个品装完，末节点 = 全部装完） */
  stages: LoadStage[]
}

/** 名称分隔符：库只给 string name，用分隔符号把 id 带进去再解析回来 */
const NAME_SEP = '||'

/**
 * 车次的「要货计划」→ 单箱列表（智能装车的货物来源）。
 * plan 每行是一个品 + 生产日期 + 计划箱数，车次一建好就有，不用等装板。
 */
export function boxesOfPlan(db: DB, order: Order): LoadBox[] {
  const out: LoadBox[] = []
  for (const l of order.plan ?? []) {
    const sku = db.skus.find((s) => s.id === l.skuId)
    if (!sku) continue
    const n = Math.max(0, l.boxes)
    const customer = db.customers.find((c) => c.id === sku.customerId)
    for (let i = 0; i < n; i++) {
      out.push({
        id: `${l.id}#${i}`,
        skuId: sku.id,
        sku,
        prodDate: l.prodDate,
        customerId: sku.customerId,
        customerName: customer?.short ?? customer?.name ?? '未分组',
        weight: Math.max(0, sku.boxWeight || 0),
      })
    }
  }
  return out
}

/** 车次里的板 → 单箱列表（保留给可能的旧调用；智能装车已改用 plan） */
export function boxesOfOrder(db: DB, order: Order): LoadBox[] {
  const out: LoadBox[] = []
  for (const p of order.pallets) {
    const sku = db.skus.find((s) => s.id === p.skuId)
    if (!sku) continue
    const n = Math.max(0, palletBoxes(p))
    const customer = db.customers.find((c) => c.id === sku.customerId)
    for (let i = 0; i < n; i++) {
      out.push({
        id: `${p.id}#${i}`,
        skuId: sku.id,
        sku,
        prodDate: p.prodDate,
        customerId: sku.customerId,
        customerName: customer?.short ?? customer?.name ?? '未分组',
        weight: Math.max(0, sku.boxWeight || 0),
      })
    }
  }
  return out
}

/** 车次涉及的品（按首次出现顺序） */
export function skusOfBoxes(boxes: LoadBox[]): {
  skuId: string; name: string; customerId: string; customerName: string; boxes: number
}[] {
  const out: {
    skuId: string; name: string; customerId: string; customerName: string; boxes: number
  }[] = []
  const map = new Map<string, number>()
  for (const b of boxes) {
    const i = map.get(b.skuId)
    if (i === undefined) {
      map.set(b.skuId, out.length)
      out.push({
        skuId: b.skuId,
        name: b.sku.nick || b.sku.shortName,
        customerId: b.customerId,
        customerName: b.customerName,
        boxes: 1,
      })
    } else {
      out[i].boxes++
    }
  }
  return out
}

/**
 * 自动排序：返回 skuId 顺序（先 = 先装 = 车厢最里）。
 * - unload：按车次收货方勾选顺序的「逆序」——先卸的靠门，所以要后装。
 * - weight：单箱重的品排在前面（重的铺底、往里）。
 */
export function autoOrder(order: Order, boxes: LoadBox[], mode: Exclude<LoadMode, 'manual'>): string[] {
  const groups = skusOfBoxes(boxes)
  const ids = order.customerIds && order.customerIds.length > 0
    ? order.customerIds
    : order.customerId ? [order.customerId] : []

  if (mode === 'unload') {
    // 先卸的靠门 = 后装：items 顺序按收货方逆序
    const rank = new Map<string, number>()
    ids.forEach((id, i) => rank.set(id, i))
    return [...groups].sort(
      (a, b) => (rank.get(b.customerId) ?? 99) - (rank.get(a.customerId) ?? 99),
    ).map((g) => g.skuId)
  }

  // weight：重箱优先铺底
  const weightOf = new Map<string, number>()
  for (const b of boxes) weightOf.set(b.skuId, b.weight)
  return [...groups].sort((a, b) => (weightOf.get(b.skuId) ?? 0) - (weightOf.get(a.skuId) ?? 0)).map((g) => g.skuId)
}

/** 求解一次装车 */
export function solveLoad(
  db: DB,
  order: Order,
  truck: Pick<Truck, 'L' | 'W' | 'H' | 'maxWeight'>,
  opts: { mode: LoadMode; manualOrder?: string[] },
): LoadSolution {
  const boxes = boxesOfPlan(db, order)
  const groups = skusOfBoxes(boxes)

  // 决定品顺序：手动 > 自动；用户没拖过的品补在后面，不会凭空消失
  let skuOrder: string[]
  if (opts.mode === 'manual' && opts.manualOrder && opts.manualOrder.length > 0) {
    const seen = new Set(opts.manualOrder.filter((id) => groups.some((g) => g.skuId === id)))
    skuOrder = [...seen, ...groups.map((g) => g.skuId).filter((id) => !seen.has(id))]
  } else {
    skuOrder = autoOrder(order, boxes, opts.mode === 'manual' ? 'unload' : opts.mode)
  }

  // 同一品的箱挨着输入 → 库会把它摆到相邻位置，现场好找、好卸
  const rank = new Map(skuOrder.map((id, i) => [id, i]))
  const ordered = [...boxes].sort((a, b) => {
    const ra = rank.get(a.skuId) ?? 999
    const rb = rank.get(b.skuId) ?? 999
    if (ra !== rb) return ra - rb
    if (a.prodDate !== b.prodDate) return a.prodDate.localeCompare(b.prodDate)
    return a.id.localeCompare(b.id)
  })

  const items: Item3D[] = ordered.map((b) => ({
    name: `${b.id}${NAME_SEP}${b.skuId}`,
    // width 映射到车厢长度 L，height 映射到高度 H，depth 映射到车厢宽度 W
    width: Math.max(1, b.sku.boxL),
    height: Math.max(1, b.sku.boxH),
    depth: Math.max(1, b.sku.boxW),
    weight: b.weight,
    // 朝向由 orientations() 按用户定义的 ABC 四面规则在 packWalls 里挑，不依赖库的旋转机制
  }))

  const byId = new Map(boxes.map((b) => [b.id, b]))
  const L = Math.max(1, truck.L)
  const H = Math.max(1, truck.H)
  const W = Math.max(1, truck.W)
  const result = packWalls(items, {
    name: '车厢',
    width: L,
    height: H,
    depth: W,
    maxWeight: truck.maxWeight > 0 ? truck.maxWeight : Number.POSITIVE_INFINITY,
  })
  const marks = result.marks

  const placed: PlacedBox[] = []
  for (const bin of result.packedBins) {
    for (const p of bin.items as readonly PackedItem3D[]) {
      const id = String(p.name).split(NAME_SEP)[0]
      const box = byId.get(id)
      if (!box) continue
      const [x, y, z] = p.position
      const [dx, dy, dz] = p.dimension
      placed.push({ box, x, y, z, dx, dy, dz, rotation: Number(p.rotationType) })
    }
  }

  /** 按装货进度的快照：两个阶段节点（第一行铺完 / 第一面铺好）+ 按品分期节点 */
  const stages: LoadStage[] = []
  {
    let cursor = 0
    let usedVol = 0
    let wsum = 0
    let mx = 0
    let my = 0
    let mz = 0

    /** 把 cursor 推进到 end（累计统计量），返回新增的切片 */
    const swallowTo = (end: number): PlacedBox[] => {
      const from = cursor
      const to = Math.min(end, placed.length)
      for (; cursor < to; cursor++) {
        const p = placed[cursor]
        const w = Math.max(0.001, p.box.weight)
        wsum += w
        mx += (p.x + p.dx / 2) * w
        my += (p.y + p.dy / 2) * w
        mz += (p.z + p.dz / 2) * w
        usedVol += p.dx * p.dy * p.dz
      }
      return placed.slice(from, to)
    }
    const linesOfSlice = (slice: PlacedBox[]): LoadLine[] => {
      const m = new Map<string, LoadLine>()
      for (const p of slice) {
        const s = p.box.skuId
        const cx = p.x + p.dx / 2
        const cur = m.get(s)
        if (cur) { cur.boxes++; cur.avgX += cx; cur.weight += p.box.weight }
        else m.set(s, {
          skuId: s, name: p.box.sku.nick || p.box.sku.shortName,
          customerName: p.box.customerName, prodDate: p.box.prodDate,
          boxes: 1, avgX: cx, weight: p.box.weight,
        })
      }
      return [...m.values()].map((l) => ({ ...l, avgX: l.avgX / l.boxes })).sort((a, b) => a.avgX - b.avgX)
    }
    const makeStage = (
      kind: LoadStage['kind'],
      name: string,
      skuId: string,
      customerName: string,
      slice: PlacedBox[],
      final: boolean,
    ): LoadStage => ({
      index: stages.length + 1,
      kind,
      skuId,
      name,
      customerName,
      boxes: slice.length,
      cumulative: cursor,
      placed: placed.slice(0, cursor),
      lines: linesOfSlice(placed.slice(0, cursor)),
      usage: (usedVol / (L * W * H)) || 0,
      totalWeight: wsum,
      center: { x: wsum > 0 ? mx / wsum : L / 2, y: wsum > 0 ? my / wsum : 0 },
      lateral: wsum > 0 ? mz / wsum - W / 2 : 0,
      final,
    })

    // 节点 1：第一面最底层第一行铺完
    if (marks.firstRowEnd > 0) {
      const slice = swallowTo(marks.firstRowEnd)
      stages.push(makeStage('row', '第一行铺完', '', '', slice, false))
    }
    // 节点 2：第一面铺好
    if (marks.firstFaceEnd > 0 && marks.firstFaceEnd > cursor) {
      const slice = swallowTo(marks.firstFaceEnd)
      stages.push(makeStage('face', '第一面铺好', '', '', slice, false))
    }

    // 后续：按品分期（装完某品那一刻）
    for (let k = 0; k < skuOrder.length; k++) {
      const sid = skuOrder[k]
      // 从 cursor 起，连续取属于本品的箱（装货顺序里同品相邻）
      let end = cursor
      while (end < placed.length && placed[end].box.skuId === sid) end++
      if (end <= cursor) continue // 该品在前面阶段已吞入，跳过
      const slice = swallowTo(end)
      const g = groups.find((x) => x.skuId === sid)
      stages.push(makeStage('sku', g?.name ?? sid, sid, g?.customerName ?? '', slice, k === skuOrder.length - 1))
    }
  }

  /** 装不下的按品聚合 */
  const unfitMap = new Map<string, { skuId: string; name: string; boxes: number }>()
  for (const it of result.unfitItems) {
    const id = String(it.name).split(NAME_SEP)[0]
    const box = byId.get(id)
    if (!box) continue
    const cur = unfitMap.get(box.skuId)
    if (cur) cur.boxes++
    else unfitMap.set(box.skuId, { skuId: box.skuId, name: box.sku.nick || box.sku.shortName, boxes: 1 })
  }
  const unfit = [...unfitMap.values()]

  /** 清单：按品聚合，按平均 x（最里→门）排 */
  const lineMap = new Map<string, LoadLine>()
  for (const p of placed) {
    const s = p.box.skuId
    const cur = lineMap.get(s)
    const centerX = p.x + p.dx / 2
    if (cur) {
      cur.boxes++
      cur.avgX += centerX
      cur.weight += p.box.weight
    } else {
      lineMap.set(s, {
        skuId: s,
        name: p.box.sku.nick || p.box.sku.shortName,
        customerName: p.box.customerName,
        prodDate: p.box.prodDate,
        boxes: 1,
        avgX: centerX,
        weight: p.box.weight,
      })
    }
  }
  const lines = [...lineMap.values()]
    .map((l) => ({ ...l, avgX: l.avgX / l.boxes }))
    .sort((a, b) => a.avgX - b.avgX)

  /** 重心按重量加权，取箱中心 */
  let wsum = 0
  let mx = 0
  let my = 0
  let mz = 0
  let usedVolume = 0
  for (const p of placed) {
    const w = Math.max(0.001, p.box.weight)
    wsum += w
    mx += (p.x + p.dx / 2) * w
    my += (p.y + p.dy / 2) * w
    mz += (p.z + p.dz / 2) * w
    usedVolume += p.dx * p.dy * p.dz
  }
  const center = {
    x: wsum > 0 ? mx / wsum : L / 2,
    y: wsum > 0 ? my / wsum : 0,
  }
  const lateral = wsum > 0 ? mz / wsum - W / 2 : 0

  const warnings: string[] = []
  if (unfit.length > 0) {
    const n = unfit.reduce((s, u) => s + u.boxes, 0)
    warnings.push(`装不下 ${n} 箱：${unfit.map((u) => `${u.name} ${u.boxes} 箱`).join('、')}`)
  }
  if (Math.abs(lateral) > W * 0.15) {
    warnings.push(`货物重心偏${lateral > 0 ? '右' : '左'}约 ${Math.round(Math.abs(lateral))} mm，建议左右调匀`)
  }
  if (center.y > H * 0.6) {
    warnings.push(`重心偏高（约 ${Math.round(center.y)} mm），重货尽量往下放`)
  }
  if (Math.abs(center.x - L / 2) > L * 0.12) {
    warnings.push(`货物集中车厢${center.x < L / 2 ? '前段' : '后段'}，注意轴荷`)
  }

  return {
    placed,
    unfit,
    truck: { L, W, H, maxWeight: truck.maxWeight },
    totalBoxes: boxes.length,
    packedBoxes: placed.length,
    usage: (usedVolume / (L * W * H)) || 0,
    totalWeight: wsum,
    center,
    lateral,
    order: skuOrder,
    lines,
    warnings,
    stages,
  }
}

/** 车型档案（本地保存，跟车次无关） */
export const TRUCK_PRESET_KEY = 'inventrack-truck-presets'
export type TruckPreset = { name: string; L: number; W: number; H: number; maxWeight: number }

export function loadTruckPresets(): TruckPreset[] {
  try {
    const raw = JSON.parse(localStorage.getItem(TRUCK_PRESET_KEY) ?? '[]')
    return Array.isArray(raw) ? raw.filter((t) => t && t.name && t.L > 0) : []
  } catch {
    return []
  }
}

export function saveTruckPreset(p: TruckPreset) {
  const list = loadTruckPresets().filter((t) => t.name !== p.name)
  list.unshift(p)
  try {
    localStorage.setItem(TRUCK_PRESET_KEY, JSON.stringify(list.slice(0, 12)))
  } catch {
    /* 忽略 */
  }
}
