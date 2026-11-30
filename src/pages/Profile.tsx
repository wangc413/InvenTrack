import { useEffect, useRef, useState } from 'react'
import { clearActor, pullFromCloud, useStorageInfo } from '../lib/store'
import { Icon, toast } from '../components/UI'
import { signOut } from '../lib/cloud'
import { clearMemberCache, displayName, getMe, getMyMember, type Me as MeAccount } from '../lib/member'
import MemberAdmin from '../components/MemberAdmin'

export default function Profile({
  memberFocus = 0,
  pendingCount = 0,
}: {
  memberFocus?: number
  pendingCount?: number
}) {
  const memberRef = useRef<HTMLDivElement>(null)
  /** 成员管理分组是否展开，默认收起 */
  const [memberOpen, setMemberOpen] = useState(false)
  /** 手动同步中 */
  const [syncing, setSyncing] = useState(false)
  /** 当前账号 */
  const [account, setAccount] = useState<MeAccount | null>(null)
  const [isOwner, setIsOwner] = useState(false)
  const storage = useStorageInfo()

  /** 从底部红点点进来时，展开成员管理并滚到眼前 */
  useEffect(() => {
    if (!memberFocus) return
    setMemberOpen(true)
    const t = window.setTimeout(() => {
      memberRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 60)
    return () => window.clearTimeout(t)
  }, [memberFocus])

  useEffect(() => {
    let alive = true
    void (async () => {
      const me = await getMe()
      if (!alive || !me) return
      setAccount(me)
      try {
        const m = await getMyMember(me.uid)
        if (alive && m) setIsOwner(m.role === 'owner' && m.status === 'active')
      } catch {
        /* 读不到就当普通成员处理 */
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  const doManualSync = async () => {
    setSyncing(true)
    try {
      await pullFromCloud()
      toast('已同步最新数据')
    } catch {
      toast('同步失败，请检查网络后重试')
    } finally {
      setSyncing(false)
    }
  }

  const doLogout = async () => {
    await signOut()
    clearMemberCache()
    clearActor()
    setAccount(null)
    toast('已退出登录')
    setTimeout(() => location.reload(), 300)
  }

  return (
    <>
      <header className="topbar">
        <div style={{ flex: 1 }}>
          <h1>我的</h1>
          <div className="sub">账号 · 云同步 · 成员管理</div>
        </div>
      </header>

      <main className="page">
        {/* —— 账号 / 云同步 —— */}
        <div className="sec-title">云同步</div>
        <div className="card card-pad">
          <div className="row">
            <div className="grow">
              <div className="name" style={{ color: 'var(--ok)' }}>
                {account ? displayName(account) : '已登录'} · 数据已上云
              </div>
              <div className="meta">
                {storage.lastSyncAt > 0
                  ? `上次同步 ${new Date(storage.lastSyncAt).toLocaleTimeString('zh-CN')} · 切回页面时自动拉取`
                  : '你和同事共享同一份数据，切回页面时自动拉取最新'}
              </div>
            </div>
            <span className="tag ok">在线</span>
          </div>
          {account && (
            <div className="account-line">
              {account.providerLabel}
              {account.phoneTail ? ` · 尾号 ${account.phoneTail}` : ''}
              {isOwner ? ' · 管理员' : ''}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            <button className="btn primary" style={{ flex: 1 }} onClick={doManualSync} disabled={syncing}>
              {syncing ? '同步中…' : '立即同步'}
            </button>
            <button className="btn ghost" style={{ flex: 1 }} onClick={doLogout}>
              退出登录
            </button>
          </div>
        </div>

        {/* —— 成员管理（仅管理员可见，可折叠，默认收起）—— */}
        {account && isOwner && (
          <div ref={memberRef} className="member-anchor">
            <button className="group-toggle" onClick={() => setMemberOpen((v) => !v)}>
              <span className="group-title">成员管理</span>
              {pendingCount > 0 && !memberOpen && (
                <span className="member-pending-dot">{pendingCount > 9 ? '9+' : pendingCount}</span>
              )}
              <Icon name="chevron" size={18} className={`group-arrow ${memberOpen ? 'open' : ''}`} />
            </button>
            {memberOpen && <MemberAdmin meUid={account.uid} focus={memberFocus} />}
          </div>
        )}
      </main>
    </>
  )
}
