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

/** 一层：在「车长厚度 × 车宽」平面内铺满的一排箱，层内高度统一（取最高箱） */
type Layer = {
  y: number          // 层底高度
  height: number     // 层高（本层最高箱的高度）
  cells: PackedItem3D[]
}

/** 一面墙：x0 起点；面内箱子都顶到 x0，车长厚度可不同（朝车尾一侧参差），下一面贴最凸的箱 */
type Wall = {
  x0: number
  skuId: string
  layers: Layer[]
}

/** 铺满一层的目标：剩余宽度 <= 这个容差就当作铺满，不再折腾（用户定：约 5~10cm） */
const GAP_TOL = 100

/**
 * 把一批同品箱，沿车宽 Z 在一层里尽量铺满。
 *
 * 铺法（用户定稿）：不是每个箱死板用①，而是「按剩余宽度挑摆法」——
 *   1. 逐箱贪心：每次挑「占宽最接近剩余宽度、且能放下」的朝向，
 *      候选顺序 ①(A底占宽a) → ②(A底占宽b) → ③(B底占宽c) → ④(C底占宽c)；
 *   2. 剩缝 <= GAP_TOL(10cm) 就当铺满；
 *   3. 剩缝过大时「回退凑缝」：把末尾某个宽朝向箱换成更窄朝向，腾出宽度再塞一个箱，
 *      反复直到缝 <= 10cm 或无法再改善。
 *
 * 注意：本函数只做「层内沿 Z 的一维填充」，箱子在 z 方向依次紧贴、不重叠；
 * 高度以层内最高箱为准（layerH 会被抬升），不涉及 X/Y 方向的支撑判断（由调用方保证贴地/叠层）。
 */
function fillLayerRow(
  pool: Item3D[],
  W: number,
  x0: number,
  y: number,
  layerH: number,
  H: number,
): { placed: PackedItem3D[]; rest: Item3D[] } {
  // 每个箱的候选朝向：按 ①→②→③→④ 顺序（占宽近似从大到小）
  const cands = pool.map((it) => ({ it, list: orientations(it) }))

  const placed: PackedItem3D[] = []
  const used = new Array(pool.length).fill(false)
  let cursor = 0
  // rowH === 0 表示「层高未定」：第一个箱子自己定层高；此后其它箱子高度不能超过它
  let rowH = layerH

  const makeBox = (idx: number, dim: [number, number, number], z: number): PackedItem3D => ({
    name: pool[idx].name, width: pool[idx].width, height: pool[idx].height, depth: pool[idx].depth,
    weight: pool[idx].weight, position: [x0, y, z],
    dimension: [dim[0], dim[1], dim[2]], rotationType: rotationTypeOf(pool[idx], dim), sourceItem: pool[idx],
  })

  // 逐箱贪心：每次挑「能放下、且占宽最接近剩余宽度」的箱+朝向（best-fit，减缝）
  for (let k = 0; k < pool.length; k++) {
    const remain = W - cursor
    let bestIdx = -1
    let bestDim: [number, number, number] | null = null
    for (let i = 0; i < pool.length; i++) {
      if (used[i]) continue
      for (const d of cands[i].list) {
        // list 已按 ①②③④ 排好（占宽从大到小），第一个放得下的就是「当前剩余宽度下最宽、最贴近铺满」的
        const hOk = rowH <= 0 ? true : d[1] <= rowH + 0.001 // 层高未定时不限高
        if (d[2] <= remain + 0.001 && hOk) {
          bestIdx = i
          bestDim = d
          break
        }
      }
      if (bestIdx >= 0) break
    }
    if (bestIdx < 0) break
    const newH = rowH <= 0 ? bestDim![1] : Math.max(rowH, bestDim![1])
    if (y + newH > H + 0.001) break // 抬层高会顶到车厢顶，停
    rowH = newH
    placed.push(makeBox(bestIdx, bestDim!, cursor))
    used[bestIdx] = true
    cursor += bestDim![2]
  }

  // 回退凑缝：剩缝 > 10cm 时，尝试把「末尾」的某个箱换成更窄朝向，腾宽度再塞一个未放箱
  let gap = W - cursor
  for (let round = 0; round < 24 && gap > GAP_TOL; round++) {
    let improved = false
    // 只从末尾的箱试（避免大范围重排引入错位）
    for (let pi = placed.length - 1; pi >= 0; pi--) {
      const p = placed[pi]
      const srcIdx = pool.findIndex((x) => x.name === p.name)
      if (srcIdx < 0) continue
      const list = cands[srcIdx].list
      for (const narrower of list) {
        if (narrower[2] >= p.dimension[2] - 0.001) continue // 必须更窄
        if (narrower[1] > rowH + 0.001) continue
        const saved = p.dimension[2] - narrower[2]
        const newGap = gap + saved
        // 找未放箱里能塞进 newGap 的
        let exIdx = -1
        let exDim: [number, number, number] | null = null
        for (let i = 0; i < pool.length; i++) {
          if (used[i]) continue
          for (const d of cands[i].list) {
            if (d[2] <= newGap + 0.001 && d[1] <= rowH + 0.001) { exIdx = i; exDim = d; break }
          }
          if (exIdx >= 0) break
        }
        if (exIdx < 0) continue
        // 应用：p 变窄，其后的箱整体左移 saved，末尾追加 exIdx
        p.dimension = [narrower[0], narrower[1], narrower[2]]
        p.rotationType = rotationTypeOf(pool[srcIdx], narrower)
        for (let q = pi + 1; q < placed.length; q++) {
          placed[q].position = [x0, y, placed[q].position[2] - saved]
        }
        placed.push(makeBox(exIdx, exDim!, cursor))
        used[exIdx] = true
        cursor = cursor - saved + exDim![2]
        gap = W - cursor
        improved = true
        break
      }
      if (improved) break
    }
    if (!improved) break
  }

  const rest: Item3D[] = []
  for (let i = 0; i < pool.length; i++) if (!used[i]) rest.push(pool[i])
  return { placed, rest }
}

/**
 * 一面一墙，每面「贴地铺满第一层 → 再往上叠下一层」从下往上堆（按物理现实定稿）：
 * - 货物从车头最里（x=0）开始，沿车长一面一面往外推；
 * - 每一面内箱子都顶到面起点 x0（朝车头那面平齐），车长厚度可不同（朝车尾一侧参差），
 *   下一面贴着上一面最凸的箱继续推；
 * - 每一层在「车长 × 车宽」平面内用 fillLayerRow 按剩余宽度尽量铺满（不留大缝，①②③④ 全可用）；
 *   铺满这层后，再往上叠下一层，如此从下往上堆；
 * - 每层高度以该层最高箱为准，矮箱上方留空——箱子要么贴地、要么落在下一层顶面，绝不浮空；
 * - 一个品没装完不换品；品装完后，接着前一个品没铺满的层继续铺，不另开墙。
 */
function packWalls(items: readonly Item3D[], bin: IBin): { packedBins: { items: readonly PackedItem3D[] }[]; unfitItems: Item3D[] } {
  const packed: PackedItem3D[] = []
  const unfit: Item3D[] = []
  let weight = 0
  const L = bin.width
  const H = bin.height
  const W = bin.depth

  const walls: Wall[] = []

  /** 上一面墙的最凸 x 末端（朝车尾），下一面从这起 */
  const wallEndX = (wall: Wall): number =>
    wall.layers.reduce((mx, l) => l.cells.reduce((m, c) => Math.max(m, c.position[0] + c.dimension[0]), mx), wall.x0)

  /**
   * 把一组同品箱，从当前墙最底层起逐层铺满（每层沿车宽 fillLayerRow）。
   * 返回装不下的剩余箱（宽度/高度放不下的）。
   */
  function packGroupIntoWall(group: Item3D[], wall: Wall): Item3D[] {
    let remaining = group
    // 先补现有各层（尤其换品时，上一品可能留了没铺满的层）
    for (const layer of wall.layers) {
      if (remaining.length === 0) break
      const usedW = layer.cells.reduce((s, c) => s + c.dimension[2], 0)
      if (W - usedW <= GAP_TOL) continue // 这层已铺满
      const res = fillLayerRow(remaining, W - usedW, wall.x0, layer.y, layer.height, H)
      for (const p of res.placed) {
        p.position = [wall.x0, layer.y, usedW + p.position[2]] // 偏移到本层已铺之后
        layer.cells.push(p)
        packed.push(p)
        weight += p.weight
      }
      const maxDy = res.placed.reduce((s, p) => Math.max(s, p.dimension[1]), layer.height)
      layer.height = maxDy
      remaining = res.rest
    }

    // 剩余箱往上叠新层，逐层铺满
    while (remaining.length > 0) {
      const topY = wall.layers.length ? Math.max(...wall.layers.map((l) => l.y + l.height)) : 0
      if (topY > H - 1) break // 墙已到顶
      // 开新层：layerH 传 0 表示层高未定，由第一个箱子定层高
      const res = fillLayerRow(remaining, W, wall.x0, topY, 0, H)
      if (res.placed.length === 0) break // 一个都放不下，退出（交回上层，可能开新墙）
      const layer: Layer = { y: topY, height: 0, cells: [] }
      for (const p of res.placed) {
        layer.cells.push(p)
        packed.push(p)
        weight += p.weight
      }
      layer.height = res.placed.reduce((s, p) => Math.max(s, p.dimension[1]), 0)
      wall.layers.push(layer)
      remaining = res.rest
    }
    return remaining
  }

  // 把 items 按品分组（items 已按品连续排序，这里再兜底分组）
  const groups: { skuId: string; items: Item3D[] }[] = []
  for (const it of items) {
    const skuId = String(it.name).split(NAME_SEP)[1] ?? ''
    const last = groups[groups.length - 1]
    if (last && last.skuId === skuId) last.items.push(it)
    else groups.push({ skuId, items: [it] })
  }

  for (const g of groups) {
    let groupItems: Item3D[] = []
    for (const it of g.items) {
      if (weight + it.weight > bin.maxWeight) unfit.push(it)
      else groupItems.push(it)
    }

    while (groupItems.length > 0) {
      const wall = walls.length ? walls[walls.length - 1] : null
      if (!wall) {
        // 第一面墙：x0=0
        const first = groupItems[0]
        const orients = orientations(first)
        const dim = orients.find((d) => d[2] <= W + 0.001 && d[1] <= H + 0.001) ?? orients[0]
        if (dim[0] > L + 0.001) { unfit.push(...groupItems); break }
        const layer: Layer = { y: 0, height: dim[1], cells: [] }
        const box: PackedItem3D = {
          name: first.name, width: first.width, height: first.height, depth: first.depth,
          weight: first.weight, position: [0, 0, 0],
          dimension: [dim[0], dim[1], dim[2]], rotationType: rotationTypeOf(first, dim), sourceItem: first,
        }
        layer.cells.push(box)
        const newWall: Wall = { x0: 0, skuId: g.skuId, layers: [layer] }
        walls.push(newWall)
        packed.push(box)
        weight += first.weight
        groupItems = groupItems.slice(1)
        if (groupItems.length > 0) groupItems = packGroupIntoWall(groupItems, newWall)
        continue
      }

      // 有墙：尝试把本组箱继续铺进当前墙（换品不换墙，接着上一品没铺满的地方往上/往旁摞）
      const before = groupItems.length
      groupItems = packGroupIntoWall(groupItems, wall)
      if (groupItems.length === 0) break
      // 还有剩（这面墙放不下了）→ 开新墙
      if (groupItems.length === before) {
        // 一个都塞不进当前墙，直接开新墙（避免死循环）
      }

      // 开新墙：x0 = 上一面最凸的箱末端
      const x0 = wallEndX(wall)
      const first = groupItems[0]
      const orients = orientations(first)
      let dim = orients.find((d) => x0 + d[0] <= L + 0.001 && d[2] <= W + 0.001 && d[1] <= H + 0.001)
      if (!dim) { unfit.push(...groupItems); break }
      const layer: Layer = { y: 0, height: dim[1], cells: [] }
      const box: PackedItem3D = {
        name: first.name, width: first.width, height: first.height, depth: first.depth,
        weight: first.weight, position: [x0, 0, 0],
        dimension: [dim[0], dim[1], dim[2]], rotationType: rotationTypeOf(first, dim), sourceItem: first,
      }
      layer.cells.push(box)
      const newWall: Wall = { x0, skuId: g.skuId, layers: [layer] }
      walls.push(newWall)
      packed.push(box)
      weight += first.weight
      groupItems = groupItems.slice(1)
      if (groupItems.length > 0) groupItems = packGroupIntoWall(groupItems, newWall)
    }
  }

  return { packedBins: [{ items: packed }], unfitItems: unfit }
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
  skuId: string
  /** 这个品的名称 */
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

  /** 按品分期的快照：placed 本身就是装货顺序（同品连续），按品边界累计切片 */
  const stages: LoadStage[] = []
  {
    let cursor = 0
    let usedVol = 0
    let wsum = 0
    let mx = 0
    let my = 0
    let mz = 0
    /** 增量吞入下一片箱，累计统计量，产出该节点快照 */
    const swallow = (slice: PlacedBox[]) => {
      for (const p of slice) {
        const w = Math.max(0.001, p.box.weight)
        wsum += w
        mx += (p.x + p.dx / 2) * w
        my += (p.y + p.dy / 2) * w
        mz += (p.z + p.dz / 2) * w
        usedVol += p.dx * p.dy * p.dz
      }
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
    for (let k = 0; k < skuOrder.length; k++) {
      const sid = skuOrder[k]
      // 从 cursor 起，连续取属于本品的箱（装货顺序里同品相邻）
      let end = cursor
      while (end < placed.length && placed[end].box.skuId === sid) end++
      const slice = placed.slice(cursor, end)
      swallow(slice)
      cursor = end
      const g = groups.find((x) => x.skuId === sid)
      stages.push({
        index: k + 1,
        skuId: sid,
        name: g?.name ?? sid,
        customerName: g?.customerName ?? '',
        boxes: slice.length,
        cumulative: cursor,
        placed: placed.slice(0, cursor),
        lines: linesOfSlice(placed.slice(0, cursor)),
        usage: (usedVol / (L * W * H)) || 0,
        totalWeight: wsum,
        center: { x: wsum > 0 ? mx / wsum : L / 2, y: wsum > 0 ? my / wsum : 0 },
        lateral: wsum > 0 ? mz / wsum - W / 2 : 0,
        final: k === skuOrder.length - 1,
      })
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
