import { useEffect, useState } from 'react'
import { Icon, toast } from './UI'
import {
  approveMember,
  displayName,
  listMembers,
  rejectMember,
  removeMember,
  renameMember,
  type MemberRow,
} from '../lib/member'

/**
 * 成员管理：只有 owner 能真正操作成功，策略层已经拦住了其他人。
 * 两块独立折叠区（待审批 / 已授权），默认收起；待审批亮红点。
 */
export default function MemberAdmin({ meUid, focus = 0 }: { meUid: string; focus?: number }) {
  const [rows, setRows] = useState<MemberRow[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [editing, setEditing] = useState('')
  const [draft, setDraft] = useState('')
  const [pendingOpen, setPendingOpen] = useState(false)
  const [activeOpen, setActiveOpen] = useState(false)

  const load = async () => {
    try {
      setRows(await listMembers())
    } catch {
      toast('读取成员列表失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  // 从底部红点点进来时，展开两块列表
  useEffect(() => {
    if (!focus) return
    setPendingOpen(true)
    setActiveOpen(true)
  }, [focus])

  const act = async (
    uid: string,
    fn: () => Promise<void>,
    okMsg: string,
    after?: () => void,
  ) => {
    setBusy(uid)
    try {
      await fn()
      toast(okMsg)
      await load()
      after?.()
    } catch {
      toast('操作失败，请重试')
    } finally {
      setBusy('')
    }
  }

  const submitRename = async (uid: string) => {
    const name = draft.trim()
    if (!name) {
      toast('名字不能为空')
      return
    }
    setBusy(uid)
    try {
      await renameMember(uid, name)
      toast('昵称已更新')
      setEditing('')
      await load()
    } catch {
      toast('改名失败，请重试')
    } finally {
      setBusy('')
    }
  }

  const pending = rows.filter((r) => r.status === 'pending')
  const active = rows.filter((r) => r.status === 'active')
  const rejected = rows.filter((r) => r.status === 'rejected')

  /** 审批完成后跳到「已授权成员」列表 */
  const gotoActive = () => {
    setPendingOpen(false)
    setActiveOpen(true)
  }

  const label = (r: MemberRow) => (
    <div className="grow">
      {editing === r.uid ? (
        <div className="member-rename">
          <input
            className="member-rename-input"
            value={draft}
            autoFocus
            maxLength={20}
            placeholder="输入昵称"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitRename(r.uid)
              if (e.key === 'Escape') setEditing('')
            }}
          />
          <button
            className="btn primary member-btn"
            onClick={() => void submitRename(r.uid)}
            disabled={busy === r.uid}
          >
            保存
          </button>
          <button className="btn ghost member-btn" onClick={() => setEditing('')}>
            取消
          </button>
        </div>
      ) : (
        <>
          <div className="name">
            {displayName(r)}
            {r.uid === meUid && <span className="tag ok" style={{ marginLeft: 6 }}>我</span>}
          </div>
          <div className="meta">
            {r.identity || (r.phone_tail ? `手机号 ${r.phone_tail}` : '微信用户')}
            {r.phone_full && r.phone_tail ? ` · 完整号 ${r.phone_full}` : ''}
            {r.role === 'owner' ? ' · 管理员' : ''}
            <button
              className="member-rename-link"
              onClick={() => {
                setDraft(r.name || '')
                setEditing(r.uid)
              }}
            >
              {r.name ? '改名' : '设昵称'}
            </button>
          </div>
        </>
      )}
    </div>
  )

  if (loading) {
    return (
      <div className="card card-pad">
        <div className="row">
          <div className="grow">
            <div className="name">正在读取成员…</div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="sec-title">成员管理</div>

      {/* —— 待审批申请（可折叠，默认收起，亮红点）—— */}
      <button className="group-toggle" onClick={() => setPendingOpen((v) => !v)}>
        <span className="group-title">待审批申请</span>
        {pending.length > 0 && <span className="member-pending-dot">{pending.length}</span>}
        <Icon name="chevron" size={18} className={`group-arrow ${pendingOpen ? 'open' : ''}`} />
      </button>
      {pendingOpen && (
        <>
          <div className="card">
            {pending.length === 0 ? (
              <div className="card-pad meta">暂无待审批申请</div>
            ) : (
              pending.map((r) => (
                <div className="row" key={r.uid}>
                  {label(r)}
                  <button
                    className="btn primary member-btn"
                    onClick={() =>
                      act(r.uid, () => approveMember(r.uid), '已通过，对方即将进入', gotoActive)
                    }
                    disabled={busy === r.uid}
                  >
                    通过
                  </button>
                  <button
                    className="btn ghost member-btn"
                    onClick={() =>
                      act(r.uid, () => rejectMember(r.uid), '已拒绝', gotoActive)
                    }
                    disabled={busy === r.uid}
                  >
                    拒绝
                  </button>
                </div>
              ))
            )}
          </div>
          {rejected.length > 0 && (
            <>
              <div className="sec-title" style={{ marginTop: 12 }}>已拒绝</div>
              <div className="card">
                {rejected.map((r) => (
                  <div className="row" key={r.uid}>
                    {label(r)}
                    <button
                      className="btn ghost member-btn"
                      onClick={() =>
                        act(r.uid, () => approveMember(r.uid), '已通过', gotoActive)
                      }
                      disabled={busy === r.uid}
                    >
                      改用通过
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {/* —— 已授权成员（可折叠，默认收起）—— */}
      <button className="group-toggle" onClick={() => setActiveOpen((v) => !v)}>
        <span className="group-title">已授权成员</span>
        <span className="group-count">{active.length} 人</span>
        <Icon name="chevron" size={18} className={`group-arrow ${activeOpen ? 'open' : ''}`} />
      </button>
      {activeOpen && (
        <div className="card">
          {active.map((r) => (
            <div className="row" key={r.uid}>
              {label(r)}
              {r.uid !== meUid && (
                <button
                  className="btn ghost member-btn danger"
                  onClick={() => {
                    if (!confirm(`把「${displayName(r)}」移出团队？对方将立刻无法读写数据。`)) return
                    void act(r.uid, () => removeMember(r.uid), '已移出')
                  }}
                  disabled={busy === r.uid}
                >
                  移出
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="ledger-hint">
        新同事登录并申请后会出现在「待审批」，通过即可进入。完整手机号仅管理员可见；移出后对方下一次请求就会被数据库拒绝。
      </div>
    </>
  )
}
