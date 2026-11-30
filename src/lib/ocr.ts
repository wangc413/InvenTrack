/**
 * 单号照片识别（云端大模型多模态）。
 *
 * 识别走 WorkBuddy 云服务的免密钥大模型：把单号照片发给多模态模型，
 * 让它"看懂"单据版面、自动纠错，返回结构化的字段。
 * 比离线 OCR（tesseract）准确得多，能应付倾斜、反光、低分辨率。
 *
 * 单号是「安徽橡果糯香食品有限公司 销售出库单」的固定印刷表格，字段稳定：
 *   - 客户（收货方）
 *   - 客户收货地址
 *   - 单据日期
 *   - 商品明细：品名 / 数量（件=箱）/ 批次（生产日期）/ 规格
 *
 * 识别结果由用户确认后填入表单，识别不准的字段手动改。
 */

import { cloud } from './cloud'

export type OcrLine = {
  /** 品名原文 */
  name: string
  /** 数量（件），1 件 = 1 箱 */
  qty: number
  /** 批次 / 生产日期，如 20261105（会转成 2026-11-05） */
  batch: string
  /** 规格原文，如 800g*8袋 */
  spec: string
}

export type OcrResult = {
  /** 客户（收货方）名，如「臻惠连（上海）供应链有限公司」 */
  customer: string
  /** 客户收货地址 */
  address: string
  /** 单据日期 YYYY-MM-DD */
  date: string
  /** 单据编号，如 XSCK-20261114-00001 */
  billNo: string
  /** 商品明细行 */
  lines: OcrLine[]
  /** 识别出的全文（调试 / 兜底用） */
  raw: string
}

/** 识别阶段：界面据此点亮步骤条 */
export type OcrStage = 'read' | 'compress' | 'connect' | 'recognize' | 'parse'

/** 流式浮现用的「已看到什么」——值可能还没写完，仅作进度展示 */
export type OcrFields = {
  customer: string
  address: string
  date: string
  billNo: string
  /** 已经出现的商品行数 */
  lineCount: number
}

export type OcrProgress = {
  stage: OcrStage
  fields: OcrFields
}

const EMPTY_FIELDS: OcrFields = {
  customer: '',
  address: '',
  date: '',
  billNo: '',
  lineCount: 0,
}

// 值可能还没输出完（引号尚未闭合），所以只匹配到引号或文本结尾即止
const RE_CUSTOMER = /"customer"\s*:\s*"([^"\\]*)/
const RE_ADDRESS = /"address"\s*:\s*"([^"\\]*)/
const RE_DATE = /"date"\s*:\s*"([^"\\]*)/
const RE_BILLNO = /"billNo"\s*:\s*"([^"\\]*)/
const RE_LINE_NAME = /"name"\s*:\s*"[^"]+"/g

/** 从尚不完整的 JSON 片段里抠出已经出现的字段，供界面逐个显示 */
function peekFields(text: string): OcrFields {
  const pick = (re: RegExp) => {
    const m = re.exec(text)
    return m ? m[1].trim() : ''
  }
  const names = text.match(RE_LINE_NAME)
  return {
    customer: pick(RE_CUSTOMER),
    address: pick(RE_ADDRESS),
    // 日期只在凑够完整 8 位时才显示，避免浮现出半截数字
    date: normDate(pick(RE_DATE)),
    billNo: pick(RE_BILLNO),
    lineCount: names ? names.length : 0,
  }
}

/** 归一化日期：20261105 / 2026-11-05 / 2026/11/05 → 2026-11-05 */
function normDate(s: string): string {
  const m = String(s || '').replace(/[^\d]/g, '')
  if (/^\d{8}$/.test(m)) return `${m.slice(0, 4)}-${m.slice(4, 6)}-${m.slice(6, 8)}`
  return ''
}

/** 从一串文本抠整数 */
function pickNum(s: unknown): number {
  const m = String(s ?? '').replace(/[^\d]/g, '')
  return m ? Number(m) : 0
}

/** 模型返回的明细行（宽松类型，逐字段清洗） */
type RawLine = {
  name?: unknown
  qty?: unknown
  batch?: unknown
  spec?: unknown
}

/** 把模型返回的 JSON 清洗成规范的 OcrResult */
function normalizeJson(obj: unknown, rawText: string): OcrResult {
  const o = (obj && typeof obj === 'object' ? obj : {}) as Record<string, unknown>
  const customer = String(o.customer ?? o['客户'] ?? '').trim()
  const address = String(o.address ?? o['地址'] ?? o['收货地址'] ?? '').trim()
  const date = normDate(String(o.date ?? o['日期'] ?? o['单据日期'] ?? ''))
  const billNo = String(o.billNo ?? o['单据编号'] ?? o['编号'] ?? '').trim()

  const rawLines = Array.isArray(o.lines ?? o['明细'] ?? o['items'])
    ? ((o.lines ?? o['明细'] ?? o['items']) as RawLine[])
    : []
  const lines: OcrLine[] = rawLines
    .map((l) => {
      const name = String(l?.name ?? '').trim()
      const qty = pickNum(l?.qty)
      const batch = normDate(String(l?.batch ?? l?.prodDate ?? ''))
      const spec = String(l?.spec ?? '').trim()
      if (!name) return null
      return { name, qty, batch, spec }
    })
    .filter((x): x is OcrLine => x !== null)

  return { customer, address, date, billNo, lines, raw: rawText }
}

/** 让模型输出 JSON 的 system 提示词 */
const SYSTEM_PROMPT = [
  '你是一个单据识别助手。用户会给你一张「销售出库单」照片，请识别其中的关键信息。',
  '只输出一个 JSON 对象，不要输出任何解释、markdown 代码块或多余文字。JSON 结构如下：',
  '{',
  '  "customer": "客户/收货方公司全称",',
  '  "address": "客户收货地址",',
  '  "date": "单据日期，格式 YYYY-MM-DD",',
  '  "billNo": "单据编号",',
  '  "lines": [',
  '    { "name": "商品名称", "spec": "规格", "qty": 数量, "batch": "批次或生产日期，格式 YYYYMMDD" }',
  '  ]',
  '}',
  '要求：',
  '- 数量 qty 是整数，单位是「件」；',
  '- 识别不出来的字段用空字符串 ""；没有明细就输出空数组 []；',
  '- 品名、客户名尽量保留原文，不要臆造。',
].join('\n')

/** 提取 JSON：模型可能包在 ```json ... ``` 或混有前后文字里 */
function extractJson(text: string): unknown {
  // 去掉 markdown 代码块
  let t = text.replace(/```(?:json)?/gi, '').trim()
  // 找第一个 { 到最后一个 } 之间的内容
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start >= 0 && end > start) t = t.slice(start, end + 1)
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

/** 懒加载：缓存一个支持图片的模型 id，避免每次识别都查一遍 */
let modelIdPromise: Promise<string> | null = null

function pickImageModel(): Promise<string> {
  if (!modelIdPromise) {
    modelIdPromise = (async () => {
      const models = await cloud.llm.models.list()
      // 优先挑声明支持图片的模型；其次挑没声明 disabledMultimodal 的
      const pick =
        models.find((m) => m.supportsImages === true && m.disabledMultimodal !== true) ??
        models.find((m) => m.disabled !== true && m.disabledMultimodal !== true) ??
        models.find((m) => m.disabled !== true)
      if (!pick) throw new Error('没有可用的识别模型')
      return pick.id
    })()
  }
  return modelIdPromise
}

/** 读文件 → base64 dataURL */
function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = reject
    r.readAsDataURL(file)
  })
}

/** 把大图压到合理尺寸（转 JPEG，控制体积，同时不影响识别） */
async function preprocessImage(file: File, onDecoded?: () => void): Promise<string> {
  const dataUrl = await readFileAsDataURL(file)
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      // 图片解出来了，后面是本地压缩，告知界面进入下一阶段
      onDecoded?.()
      const MAX_W = 1600
      if (img.width <= MAX_W) {
        resolve(dataUrl)
        return
      }
      const scale = MAX_W / img.width
      const canvas = document.createElement('canvas')
      canvas.width = MAX_W
      canvas.height = Math.round(img.height * scale)
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        resolve(dataUrl)
        return
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      resolve(canvas.toDataURL('image/jpeg', 0.9))
    }
    img.onerror = () => resolve(dataUrl)
    img.src = dataUrl
  })
}

/**
 * 识别一张单号照片，返回结构化字段。
 * 图片通过文件读进来（不存档），识别完即释放。
 *
 * onProgress 可选：报告当前阶段和「已经识别出什么」，
 * 让界面能显示真实步骤 + 字段逐个浮现，而不是干等一句话。
 * 注意这只是过程展示，最终结果仍以返回值（完整校验过的 JSON）为准。
 */
export async function recognizeBill(
  file: File,
  onProgress?: (p: OcrProgress) => void,
): Promise<OcrResult> {
  const emit = (stage: OcrStage, text?: string) => {
    if (!onProgress) return
    try {
      onProgress({ stage, fields: text === undefined ? EMPTY_FIELDS : peekFields(text) })
    } catch {
      /* 界面回调异常不能影响识别本身 */
    }
  }

  emit('read')
  const img = await preprocessImage(file, () => emit('compress'))
  emit('connect')
  const model = await pickImageModel()
  emit('recognize')

  // 收集流式返回的完整文本
  let answer = ''
  let lastEmit = 0
  for await (const chunk of cloud.llm.chat.completions.create({
    model,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: '请识别这张销售出库单，按约定输出 JSON。' },
          { type: 'image_url', image_url: { url: img } },
        ],
      },
    ],
    stream: true,
    response_format: { type: 'json_object' },
  })) {
    const delta = chunk.choices?.[0]?.delta?.content
    if (!delta) continue
    answer += delta
    // 节流刷新：约每 120ms 更新一次字段，避免每来一片就重渲染
    const now = Date.now()
    if (now - lastEmit > 120) {
      lastEmit = now
      emit('recognize', answer)
    }
  }
  // 收尾补一次，保证最后出现的字段也显示出来
  emit('recognize', answer)

  // 调试：打印识别原文，方便定位「没识别出内容」是模型问题还是解析问题
  console.log('[OCR] 模型返回：\n' + answer)

  // 进入整理阶段时保留最后浮现的字段，不要清空，避免界面闪一下
  emit('parse', answer)
  const json = extractJson(answer)
  if (json) return normalizeJson(json, answer)

  // 兜底：模型没返回合法 JSON，尽量用原始文本拼一个空结果（交给用户手填）
  return {
    customer: '',
    address: '',
    date: '',
    billNo: '',
    lines: [],
    raw: answer,
  }
}

/** 兼容旧接口：释放识别资源（云端无本地 worker，留空实现） */
export async function disposeOcr() {
  /* 无本地资源需释放 */
}
