import { useCallback, useEffect, useState, type ReactNode } from 'react'
import LoginPanel from './LoginPanel'
import { toast, ToastHost } from './UI'
import { initStore, setActor, clearActor, startCloudPolling } from '../lib/store'
import { signOut } from '../lib/cloud'
import {
  applyJoin,
  clearMemberCache,
  resolveAccess,
  type Access,
} from '../lib/member'

type Phase = 'checking' | 'guest' | 'blocked' | 'error' | 'ready'

/**
 * 准入闸门：应用的第一道门。
 *
 * 加锁之后未登录的人进不到任何业务页面，所以登录不再藏在「数据」页里，
 * 而是成为启动后的第一屏。数据层的 RLS 是硬边界，这里负责把「没有权限」
 * 这件事讲清楚，并且**绝不**在放行前初始化数据、拉取云端快照。
 */
export default function AccessGate({ children }: { children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>('checking')
  const [access, setAccess] = useState<Access | null>(null)
  const [booted, setBooted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [nickname, setNickname] = useState('')

  const check = useCallback(async () => {
    const a = await resolveAccess()
    setAccess(a)
    if (a.state === 'active' && a.me) {
      // 责任到人：放行后注入当前操作者，之后所有流水自动盖上此快照
      setActor(a.me.uid, a.me.name)
      setPhase('ready')
    } else {
      clearActor()
      if (a.state === 'guest') setPhase('guest')
      else if (a.state === 'error') setPhase('error')
      else setPhase('blocked')
    }
  }, [])

  useEffect(() => {
    void check()
  }, [check])

  // 只有放行之后才读本地数据、拉云端快照——顺序不能反
  useEffect(() => {
    if (phase !== 'ready') return
    let alive = true
    initStore()
      .catch(() => undefined)
      .finally(() => {
        if (!alive) return
        setBooted(true)
        startCloudPolling()
      })
    return () => {
      alive = false
    }
  }, [phase])

  // 待批准时自动盯着状态，管理员点通过后无需手动刷新
  useEffect(() => {
    if (phase !== 'blocked' || access?.state !== 'pending') return
    const timer = setInterval(() => {
      void check()
    }, 20000)
    return () => clearInterval(timer)
  }, [phase, access?.state, check])

  const doApply = async () => {
    if (!access?.me) return
    setBusy(true)
    try {
      const r = await applyJoin(access.me, nickname)
      if (!r.ok) {
        toast(r.error ?? '提交失败，请重试')
        return
      }
      toast('申请已提交，等待管理员批准')
      await check()
    } catch {
      toast('提交失败，请检查网络')
    } finally {
      setBusy(false)
    }
  }

  const doSignOut = async () => {
    setBusy(true)
    try {
      await signOut()
      clearMemberCache()
      clearActor()
      await check()
    } catch {
      toast('退出失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  if (phase === 'checking') {
    return <Splash text="正在校验访问权限…" />
  }

  if (phase === 'guest') {
    return (
      <>
        <LoginPanel onSuccess={check} />
        <ToastHost />
      </>
    )
  }

  if (phase === 'error') {
    return (
      <div className="gate">
        <div className="gate-card">
          <div className="gate-brand">
            <span className="gate-logo">发</span>
            <div>
              <div className="gate-name">发货助手</div>
              <div className="gate-tag">团队内部</div>
            </div>
          </div>
          <h1 className="gate-title">连不上服务器</h1>
          <p className="gate-sub">校验访问权限失败，请检查网络后重试</p>
          <button className="btn primary gate-main" onClick={() => void check()}>
            重试
          </button>
          <div className="gate-foot">
            <button type="button" onClick={doSignOut} disabled={busy}>
              切换账号
            </button>
          </div>
        </div>
        <ToastHost />
      </div>
    )
  }

  if (phase === 'blocked' && access?.me) {
    const me = access.me
    const pending = access.state === 'pending'
    const rejected = access.state === 'rejected'
    return (
      <div className="gate">
        <div className="gate-card">
          <div className="gate-brand">
            <span className="gate-logo">发</span>
            <div>
              <div className="gate-name">发货助手</div>
              <div className="gate-tag">团队内部</div>
            </div>
          </div>

          <h1 className="gate-title">{pending ? '等待管理员批准' : rejected ? '申请未通过' : '未获授权'}</h1>
          <p className="gate-sub">
            {pending
              ? '申请已提交，管理员通过后会自动进入'
              : rejected
                ? '这个账号的申请被拒绝了，可以重新提交'
                : '这个账号不在团队名单内'}
          </p>

          <div className="gate-account">
            <div className="gate-account-row">
              <span>登录标识</span>
              <b>{me.identity}</b>
            </div>
            {me.nickname && (
              <div className="gate-account-row">
                <span>昵称</span>
                <b>{me.nickname}</b>
              </div>
            )}
            <div className="gate-account-row">
              <span>登录方式</span>
              <b>{me.providerLabel}{me.phoneTail ? ` · 尾号 ${me.phoneTail}` : ''}</b>
            </div>
            <div className="gate-account-row">
              <span>账号 ID</span>
              <b className="gate-uid">{me.uid}</b>
            </div>
          </div>

          {!pending && (
            <div className="gate-nickname">
              <label htmlFor="apply-nickname">
                你的昵称 <span>选填 · 不填就显示登录标识</span>
              </label>
              <input
                id="apply-nickname"
                className="gate-nickname-input"
                value={nickname}
                maxLength={20}
                placeholder={me.identity}
                onChange={(e) => setNickname(e.target.value)}
                disabled={busy}
              />
            </div>
          )}

          {pending ? (
            <div className="gate-pending">
              <span className="gate-dot" />
              每 20 秒自动检查一次，也可以手动刷新
            </div>
          ) : (
            <button className="btn primary gate-main" onClick={doApply} disabled={busy}>
              {busy ? '提交中…' : rejected ? '重新申请' : '申请加入团队'}
            </button>
          )}

          <div className="gate-foot">
            <button type="button" onClick={() => void check()} disabled={busy}>
              刷新状态
            </button>
            <span className="gate-sep">·</span>
            <button type="button" onClick={doSignOut} disabled={busy}>
              切换账号
            </button>
          </div>
        </div>
        <ToastHost />
      </div>
    )
  }

  if (!booted) return <Splash text="正在加载数据…" />

  return <>{children}</>
}

function Splash({ text }: { text: string }) {
  return (
    <div className="gate">
      <div className="gate-splash">{text}</div>
    </div>
  )
}
