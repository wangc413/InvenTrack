/**
 * 把 OCR 识别出的「客户名 / 品名」归一化匹配到系统里的 customer / SKU。
 *
 * 难点：单号上的客户名（如「河南哆雅食品有限公司」）和系统里的品牌
 * （如「哆雅鲜享」）是两套命名；品名（如「50g哆雅鲜享1000g糯米烧麦」）
 * 里带品牌前缀、克重、规格等噪声。所以只能做「关键词包含」的模糊匹配，
 * 匹配不到或拿不准就返回空，交给用户在表单里手选。
 */

import type { Customer, Sku } from './store'

/** 去掉品名里的品牌/克重/规格噪声，留下「品类」关键词集合 */
const CATEGORY_KEYS = [
  '糯米烧麦', '猪肉香菇烧麦', '猪肉香烧麦', '腊肠烧麦', '火腿玉米烧麦', '纸皮烧麦',
  '梅干菜烧麦', '咸蛋黄纸皮烧麦', '肉汁烧麦', '肉松咸蛋黄松仁纸皮烧麦',
  '鲜汁大肉包', '鲜汁肉包', '猪肉包', '梅干菜肉包', '梅干菜包', '香菇青菜包',
  '翡翠香菇青菜包', '翡翠香菇大菜包', '豆沙包', '酱肉包', '奥尔良鸡肉包',
  '肉末粉丝包', '香辣粉丝包', '招牌肉包', '流心豆沙包', '捞面小笼包',
  '火锅味老面小笼包', '黑猪肉老面小笼包', '黑猪肉小笼包',
  '荷香糯米鸡', '糯米鸡', '菜团子',
  '猪肉水饺', '水饺', '猪肉三鲜水饺', '猪肉大葱水饺', '猪肉白菜水饺', '猪肉香菇水饺',
  '猪肉芹菜水饺', '猪肉玉米水饺', '猪肉韭菜水饺', '韭菜鸡蛋水饺', '黑猪肉虾仁水饺',
  '黑芝麻汤圆', '宁波汤圆', '汤圆',
]

/**
 * 收货方别名映射：单号上的「客户全称」和系统里建的「客户/品牌名」常常是两套命名。
 * 这里把已知的对应关系显式登记：识别出的客户名里只要「包含」某个别名关键词，
 * 就直接归到对应的系统客户（按系统 customer.name 精确命中）。
 *
 * 例如：单号客户「臻惠选（上海）供应链有限公司」→ 系统「盒马」。
 * 新关系往这里加一行即可，无需改数据。
 */
const CUSTOMER_ALIASES: { alias: string; target: string }[] = [
  { alias: '臻惠选', target: '盒马' },
  { alias: '快乐猴', target: '快乐猴' },
  { alias: '美菜网', target: '美菜' },
  { alias: '河南哆雅', target: '哆雅鲜享' },
  { alias: '安徽菜洋洋', target: '菜洋洋' },
]

/**
 * 客户名 → 系统 customer 的模糊匹配。
 * 策略：客户全称里通常包含品牌名（如「哆雅」「蒸来思」「快乐猴」），
 * 拿系统 customer.name 去客户名里查「包含」。
 */
export function matchCustomer(customers: Customer[], ocrName: string): Customer | null {
  const n = ocrName.replace(/[\s（）()【】]/g, '')
  if (!n) return null
  // 1) 别名映射优先：识别名里命中别名关键词 → 直接锁定对应系统客户
  for (const { alias, target } of CUSTOMER_ALIASES) {
    if (n.includes(alias)) {
      const hit = customers.find((c) => c.name.replace(/\s/g, '') === target)
      if (hit) return hit
    }
  }
  // 2) 先精确/包含匹配系统 customer 全名
  for (const c of customers) {
    if (n.includes(c.name.replace(/\s/g, ''))) return c
  }
  // 再拿 short 匹配
  for (const c of customers) {
    if (c.short && n.includes(c.short.replace(/\s/g, ''))) return c
  }
  // 品牌关键字兜底：把 customer 名拆成 2 字以上的片段，命中即返回
  for (const c of customers) {
    const seg = c.name.replace(/\s/g, '')
    for (let len = Math.min(3, seg.length); len >= 2; len--) {
      for (let i = 0; i + len <= seg.length; i++) {
        const piece = seg.slice(i, i + len)
        if (piece.length >= 2 && n.includes(piece)) return c
      }
    }
  }
  return null
}

/**
 * 品名 → 该客户名下 SKU 的模糊匹配。
 * 在确定客户之后调用，只在客户名下找，避免跨品牌误配。
 * 策略：从品名里提取「品类关键词」，拿关键词去 sku.name / shortName / nick 里匹配；
 * 命中最长的关键词（越具体越准）。
 */
export function matchSku(skus: Sku[], ocrName: string): Sku | null {
  const n = ocrName.replace(/[\s（）()【】×xX*]/g, '')
  if (!n) return null
  let best: Sku | null = null
  let bestLen = 0
  for (const sku of skus) {
    const candidates = [sku.name, sku.shortName, sku.nick ?? ''].filter(Boolean)
    for (const cand of candidates) {
      const key = cand.replace(/[\s（）()【】×xX*]/g, '')
      if (!key || key.length < 2) continue
      // 品类词在品名里命中：优先用 CATEGORY_KEYS 里的具体词
      for (const cat of CATEGORY_KEYS) {
        if (n.includes(cat) && key.includes(cat) && cat.length > bestLen) {
          best = sku
          bestLen = cat.length
        }
      }
      // 兜底：sku 名去品牌前缀后的主体词，被品名包含
      const shortKey = key.replace(/^[\u4e00-\u9fa5]{1,4}(?=\d)/, '')
      if (shortKey.length >= 3 && n.includes(shortKey) && shortKey.length > bestLen) {
        best = sku
        bestLen = shortKey.length
      }
    }
  }
  return best
}

/** 从 OCR 品名里提取「克重」，用于在多个同品类里进一步区分（如 50g vs 70g 糯米烧麦） */
export function pickGrams(ocrName: string): number {
  const m = ocrName.match(/(\d+)\s*g/i)
  return m ? Number(m[1]) : 0
}

/**
 * 二次精匹配：先按品类粗筛出候选，再用克重/规格进一步区分。
 * 返回评分最高的 sku，评分 = 品类命中 + 克重命中 + 规格命中。
 */
export function matchSkuSmart(skus: Sku[], ocrName: string, ocrSpec: string): Sku | null {
  const n = ocrName.replace(/[\s（）()【】×xX*]/g, '')
  const grams = pickGrams(ocrName)
  const specG = pickGrams(ocrSpec)
  let best: Sku | null = null
  let bestScore = -1
  for (const sku of skus) {
    let score = 0
    const full = `${sku.name}${sku.shortName}${sku.nick ?? ''}`.replace(/[\s（）()【】×xX*]/g, '')
    for (const cat of CATEGORY_KEYS) {
      if (n.includes(cat) && full.includes(cat)) {
        score += cat.length
        break
      }
    }
    if (score === 0) continue
    const skuG = pickGrams(sku.name) || pickGrams(sku.shortName)
    if (grams > 0 && skuG > 0 && grams === skuG) score += 100
    if (specG > 0 && skuG > 0 && specG === skuG) score += 100
    // 规格字符串里的数字袋数一致也加分
    if (ocrSpec && sku.spec) {
      const a = ocrSpec.replace(/[^\d]/g, '')
      const b = sku.spec.replace(/[^\d]/g, '')
      if (a && b && a === b) score += 50
    }
    if (score > bestScore) {
      bestScore = score
      best = sku
    }
  }
  return best
}

/**
 * 在「全部 SKU」里按品名匹配（不限定客户范围）。
 * 关键：品名里带品牌前缀（如「超合算」「众口鲜」「快乐猴」「冷丰」……），
 * 品牌词命中能显著加分，从而在多个品牌同品类里锁定正确的那个品。
 *
 * 打分维度（按重要度）：
 *  1. 品牌词命中（品名里的品牌 → sku.name 里的品牌） +400
 *  2. 品类词命中（大肉包/烧麦/水饺/菜团子/糯米鸡…） +品类词长度
 *  3. 克重命中（80g/50g/70g…） +200
 *  4. 规格数字命中（袋数/克重数字串一致） +100
 * 分数低于阈值（品类没命中）判定为「匹配不到」，返回 null。
 */
export function matchSkuGlobal(skus: Sku[], ocrName: string, ocrSpec: string): Sku | null {
  const n = ocrName.replace(/[\s（）()【】×xX*]/g, '')
  if (!n) return null
  const grams = pickGrams(ocrName)
  const specG = pickGrams(ocrSpec)
  let best: Sku | null = null
  let bestScore = 0

  for (const sku of skus) {
    let score = 0
    const full = `${sku.name}${sku.shortName}${sku.nick ?? ''}`.replace(/[\s（）()【】×xX*]/g, '')

    // 品类词命中（必须命中才算有效候选）
    let catHit = 0
    for (const cat of CATEGORY_KEYS) {
      if (n.includes(cat) && full.includes(cat)) {
        catHit = Math.max(catHit, cat.length)
      }
    }
    if (catHit === 0) continue
    score += catHit

    // 品牌词命中：从 sku.name 里提取「品牌前缀」（品类词之前的开头部分），看它是否出现在品名里
    const skuNameClean = sku.name.replace(/[\s（）()【】×xX*]/g, '')
    // 品牌前缀 = 命中品类词之前的开头部分（去数字）
    let brandSeg = ''
    for (const cat of CATEGORY_KEYS) {
      const idx = skuNameClean.indexOf(cat)
      if (idx > 0) {
        brandSeg = skuNameClean.slice(0, idx).replace(/\d/g, '')
        break
      }
    }
    if (brandSeg.length >= 2 && n.includes(brandSeg)) score += 400
    else if (brandSeg.length >= 2) {
      // 品牌名里的 2 字片段命中也算（品牌名可能被 OCR 识别错字）
      for (let len = Math.min(3, brandSeg.length); len >= 2; len--) {
        for (let i = 0; i + len <= brandSeg.length; i++) {
          const piece = brandSeg.slice(i, i + len)
          if (piece.length >= 2 && n.includes(piece)) {
            score += 250
            i = brandSeg.length
            break
          }
        }
      }
    }

    // 克重命中
    const skuG = pickGrams(sku.name) || pickGrams(sku.shortName)
    if (grams > 0 && skuG > 0 && grams === skuG) score += 200
    if (specG > 0 && skuG > 0 && specG === skuG) score += 150

    // 规格数字命中（袋数一致）
    if (ocrSpec && sku.spec) {
      const a = ocrSpec.replace(/[^\d]/g, '')
      const b = sku.spec.replace(/[^\d]/g, '')
      if (a && b && a === b) score += 100
    }

    if (score > bestScore) {
      bestScore = score
      best = sku
    }
  }

  // 品类没命中（best 为 null）或分数过低 → 视为匹配不到
  return bestScore >= 5 ? best : null
}
