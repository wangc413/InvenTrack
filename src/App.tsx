import { useEffect, useRef, useState } from 'react'
import Load from './pages/Load'
import Records from './pages/Records'
import Stock from './pages/Stock'
import Me from './pages/Me'
import Profile from './pages/Profile'
import { Icon, toast, ToastHost } from './components/UI'
import { useStorageInfo } from './lib/store'
import { getMe, getMyMember, listMembers } from './lib/member'

const TABS = [
  { key: 'ship', label: '装车', icon: 'pallet' },
  { key: 'records', label: '记录', icon: 'records' },
  { key: 'stock', label: '库存', icon: 'stock' },
  { key: 'data', label: '数据', icon: 'catalog' },
  { key: 'me', label: '我的', icon: 'me' },
] as const

type TabKey = (typeof TABS)[number]['key']

/**
 * 老链接兼容：
 * - pallet / load → 装车，record → 记录
 * - catalog（原档案页）→ 数据页，并自动展开档案模块
 * - me（原数据中心页）→ 数据页
 */
const ALIAS: Record<string, TabKey> = {
  pallet: 'ship',
  load: 'ship',
  record: 'records',
  catalog: 'data',
  me: 'data',
  // 新的「我的」页用 profile 深链，避免和老 ?tab=me（原数据页）冲突
  profile: 'me',
}

/** 支持 ?tab=stock 这样的深链，方便直接把某一页发给别人 */
function initialTab(): TabKey {
  try {
    const p = new URLSearchParams(window.location.search).get('tab')
    if (p) {
      if (ALIAS[p]) return ALIAS[p]
      if (TABS.some((t) => t.key === p)) return p as TabKey
    }
  } catch {
    /* 忽略 */
  }
  return 'ship'
}

/** 老链接 ?tab=catalog 进来时，让数据页自动展开档案模块 */
function initialCatalogFocus(): number {
  try {
    return new URLSearchParams(window.location.search).get('tab') === 'catalog' ? 1 : 0
  } catch {
    return 0
  }
}

/** 新成员申请的提示音：双音「叮咚」，不依赖外部音频文件 */
function chime() {
  try {
    type Ctor = typeof AudioContext
    const AudioCtor: Ctor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: Ctor }).webkitAudioContext
    if (!AudioCtor) return
    const ctx = new AudioCtor()
    void ctx.resume()
    const ring = (freq: number, at: number) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.type = 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + at)
      gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.22)
      osc.start(ctx.currentTime + at)
      osc.stop(ctx.currentTime + at + 0.24)
    }
    ring(784, 0)
    ring(1046.5, 0.18)
    window.setTimeout(() => void ctx.close(), 700)
  } catch {
    /* 浏览器禁止自动播放时静默失败，红点依然有效 */
  }
}

export default function App() {
  const [tab, setTab] = useState<TabKey>(initialTab)
  const [catalogFocus] = useState(initialCatalogFocus)
  const info = useStorageInfo()
  /** 只有 owner 才轮询待审批：RLS 下普通成员本来也只能看到自己那行 */
  const [isOwner, setIsOwner] = useState(false)
  const [pending, setPending] = useState(0)
  /** 递增计数器：点带红点的「我的」时让 Profile 滚到成员管理 */
  const [memberFocus, setMemberFocus] = useState(0)
  /** 已经提醒过的申请 uid；null 表示还没做过首次检查（首次不响） */
  const seenPending = useRef<Set<string> | null>(null)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const me = await getMe()
        if (!alive || !me) return
        const m = await getMyMember(me.uid)
        if (alive) setIsOwner(!!m && m.role === 'owner' && m.status === 'active')
      } catch {
        /* 读不到就当普通成员处理 */
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!isOwner) return
    let alive = true
    const check = async () => {
      // 后台标签页不打扰，切回前台会立即补一次
      if (document.hidden) return
      try {
        const rows = await listMembers()
        if (!alive) return
        const pendingUids = new Set(rows.filter((r) => r.status === 'pending').map((r) => r.uid))
        const fresh = seenPending.current
          ? [...pendingUids].filter((u) => !seenPending.current!.has(u))
          : []
        seenPending.current = pendingUids
        setPending(pendingUids.size)
        if (fresh.length > 0) {
          chime()
          toast(
            fresh.length === 1
              ? '有一位新成员申请加入，点「我的」处理'
              : `有 ${fresh.length} 位新成员申请加入，点「我的」处理`,
          )
        }
      } catch {
        /* 网络抖动忽略，下一轮再试 */
      }
    }
    void check()
    const timer = window.setInterval(() => void check(), 15000)
    const onVisible = () => {
      if (!document.hidden) void check()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [isOwner])

  const openTab = (key: TabKey) => {
    setTab(key)
    // 红点亮着时点「我的」，直接把审批列表滚到眼前
    if (key === 'me' && pending > 0) setMemberFocus((n) => n + 1)
  }

  return (
    <div className="app">
      {info.error && (
        <div className="alert" role="alert">
          <span>⚠️</span>
          <span style={{ flex: 1 }}>
            {info.error}
            <br />
            数据写入失败，请关闭后重试，或清理浏览器缓存。
          </span>
        </div>
      )}

      {tab === 'ship' && <Load />}
      {tab === 'records' && <Records />}
      {tab === 'stock' && <Stock />}
      {tab === 'data' && <Me catalogFocus={catalogFocus} />}
      {tab === 'me' && <Profile memberFocus={memberFocus} pendingCount={pending} />}

      <nav className="tabbar">
        {TABS.map((t) => (
          <button key={t.key} className={tab === t.key ? 'on' : ''} onClick={() => openTab(t.key)}>
            <span className="ico">
              <Icon name={t.icon} size={20} />
              {t.key === 'me' && pending > 0 && (
                <span className="tab-badge">{pending > 9 ? '9+' : pending}</span>
              )}
            </span>
            {t.label}
          </button>
        ))}
      </nav>

      <ToastHost />
    </div>
  )
}
