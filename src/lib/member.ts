import { cloud } from './cloud'

/**
 * 团队成员白名单。
 *
 * 权限的真正边界在数据库：app_members 里 status='active' 的 uid 才能读写业务表，
 * 其余账号（包括已登录但不在名单里的）读到的永远是 0 行。
 * 这里的代码只负责「告诉界面该显示什么」，挡不住人为绕过——所以两处都要有。
 */

export const MEMBER_TABLE = 'app_members'

/**
 * 演示模式总开关（临时）：
 * true  = 任何微信扫码 / 手机号登录成功的账号直接进入业务页，不再要求管理员审批。
 * false = 恢复原来的白名单审批制（只有 app_members.status='active' 才能进）。
 *
 * 注意：这只是前端第一道门。数据库 8 张业务表的 RLS 也有一道同样的锁，
 * 免验证必须两处一起改才真正生效；两处的还原方法记在项目日志里。
 */
export const OPEN_ACCESS = true

/** 离线通行证：校验通过后记一笔，断网时靠它放行，7 天有效 */
const CACHE_KEY = 'fahuo.member_ok.v1'
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000

export type MemberRow = {
  uid: string
  role: string
  status: string
  /** 昵称：管理员设定或本人申请时填写，可空 */
  name: string | null
  /** 登录标识：首次登录带入（微信昵称/打码手机号），锁定后不再变化 */
  identity: string | null
  phone_tail: string | null
  phone_full: string | null
  created_at?: string
}

/** 当前登录账号（不依赖成员表，只要能读到会话就能拿到） */
export type Me = {
  uid: string
  /** 显示名：昵称优先，没填就是登录标识 */
  name: string
  /** 登录标识（锁定值）：微信昵称或「手机号 xxxx」 */
  identity: string
  /** 昵称本身，空字符串表示没设 */
  nickname: string
  /** 完整手机号（手机号登录时），微信登录为空 */
  phone: string
  phoneTail: string
  providerLabel: string
}

/**
 * 显示名统一出口：昵称优先，没填回退到登录标识。
 * Uid 只用于内部识别和责任追踪，不参与显示。
 */
export function displayName(x: { name?: string | null; identity?: string | null }): string {
  return x.name?.trim() || x.identity?.trim() || '未命名账号'
}

/** 由登录会话推导出候选登录标识（首次写入用；已有锁定值以库的为准） */
function identityFromSession(sessionName: string, phone: string): string {
  if (phone) return `手机号 ${phone.slice(-4)}`
  return sessionName || '微信用户'
}

/** guest=未登录 none=已登录但没申请过 pending=待批准 rejected=被拒 active=可进 error=校验失败 */
export type AccessState = 'guest' | 'none' | 'pending' | 'rejected' | 'active' | 'error'

export type Access = {
  state: AccessState
  me: Me | null
  member: MemberRow | null
}

type SessionUser = {
  id?: string
  name?: string
  phone?: string
  provider?: string
}

/** 读当前会话，拿不到就返回 null（未登录） */
export async function getMe(): Promise<Me | null> {
  try {
    const { data, error } = await cloud.auth.getSession()
    if (error || !data) return null
    const user = (data as unknown as { user?: SessionUser }).user
    if (!user?.id) return null
    const phone = (user.phone ?? '').replace(/\D/g, '')
    const sessionName = user.name?.trim() || ''
    // 登录标识：库里有锁定值就用库的，否则用本次会话推导（首次申请时落库）
    let identity = identityFromSession(sessionName, phone)
    let nickname = ''
    try {
      const { data: row } = await cloud.database
        .from(MEMBER_TABLE)
        .select('name, identity')
        .eq('uid', user.id)
        .maybeSingle()
      const r = row as { name?: string; identity?: string } | null
      if (r?.identity?.trim()) identity = r.identity.trim()
      nickname = r?.name?.trim() || ''
    } catch {
      /* 读不到（未申请/网络抖动）就用会话推导值 */
    }
    return {
      uid: user.id,
      name: nickname || identity,
      identity,
      nickname,
      phone,
      phoneTail: phone.length >= 4 ? phone.slice(-4) : '',
      // provider 在不同登录渠道下的取值不统一，用有没有手机号来判断更稳
      providerLabel: phone ? '手机号登录' : '微信登录',
    }
  } catch {
    return null
  }
}

/** 查自己那一行（RLS 保证只能看到自己，owner 能看到全部） */
export async function getMyMember(uid: string): Promise<MemberRow | null> {
  const { data, error } = await cloud.database
    .from(MEMBER_TABLE)
    .select('uid, role, status, name, identity, phone_tail, phone_full')
    .eq('uid', uid)
    .maybeSingle()
  if (error) throw error
  return (data as MemberRow | null) ?? null
}

function readCache(): { uid: string; at: number } | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as { uid?: string; at?: number }
    if (!v.uid || !v.at) return null
    return { uid: v.uid, at: v.at }
  } catch {
    return null
  }
}

function writeCache(uid: string) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ uid, at: Date.now() }))
  } catch {
    /* 忽略：无痕模式等写不进去也不影响在线使用 */
  }
}

export function clearMemberCache() {
  try {
    localStorage.removeItem(CACHE_KEY)
  } catch {
    /* 忽略 */
  }
}

/** 断网时是否还能凭上次的通行证进入（只对同一个账号有效） */
function offlinePass(uid: string): boolean {
  const c = readCache()
  return !!c && c.uid === uid && Date.now() - c.at < CACHE_TTL
}

/**
 * 判定当前访问状态。三种结果：
 *  - active：放行，并刷新离线通行证
 *  - guest / none / pending / rejected：交给准入页
 *  - error：网络或数据库异常，若有未过期的离线通行证则仍然放行
 */
export async function resolveAccess(): Promise<Access> {
  const me = await getMe()
  if (!me) return { state: 'guest', me: null, member: null }

  // 演示模式：登录即放行，不查成员表状态。成员行仍读出来给「我的」页显示用。
  if (OPEN_ACCESS) {
    writeCache(me.uid)
    const member = await getMyMember(me.uid).catch(() => null)
    return { state: 'active', me, member }
  }

  let member: MemberRow | null
  try {
    member = await getMyMember(me.uid)
  } catch {
    if (offlinePass(me.uid)) return { state: 'active', me, member: null }
    return { state: 'error', me, member: null }
  }

  if (!member) return { state: 'none', me, member: null }
  if (member.status === 'active') {
    writeCache(me.uid)
    return { state: 'active', me, member }
  }
  if (member.status === 'rejected') return { state: 'rejected', me, member }
  return { state: 'pending', me, member }
}

/**
 * 提交加入申请（已存在待审/被拒的行时走更新，把状态改回 pending）。
 * - nickname 选填：填了存进 name 当昵称，没填就留空、显示时回退到登录标识
 * - identity 登录标识只在首次写入，之后永不覆盖（管理员改名也不碰它）
 * - 已有行只补状态/联系方式；管理员设过的昵称不覆盖
 */
export async function applyJoin(me: Me, nickname?: string): Promise<{ ok: boolean; error?: string }> {
  const wantNickname = nickname?.trim() || ''
  const existing = await getMyMember(me.uid).catch(() => null)
  if (existing) {
    const { error } = await cloud.database
      .from(MEMBER_TABLE)
      .update({
        status: 'pending',
        // 登录标识只在历史数据缺失时补一次，绝不覆盖已有值
        identity: existing.identity || me.identity,
        // 昵称：管理员设过就保留；没设过且本次填了才写
        name: existing.name || wantNickname || null,
        phone_tail: me.phoneTail || existing.phone_tail,
        phone_full: me.phone || existing.phone_full,
      })
      .eq('uid', me.uid)
    if (error) return { ok: false, error: error.message }
    return { ok: true }
  }
  const { error } = await cloud.database.from(MEMBER_TABLE).upsert(
    {
      uid: me.uid,
      role: 'member',
      status: 'pending',
      name: wantNickname || null,
      identity: me.identity,
      phone_tail: me.phoneTail || null,
      phone_full: me.phone || null,
    },
    { onConflict: 'uid' },
  )
  if (error) return { ok: false, error: error.message }
  return { ok: true }
}

/** 管理员改昵称：只改 name，绝不动 identity 和 uid */
export async function renameMember(uid: string, name: string): Promise<void> {
  const clean = name.trim()
  if (!clean) throw new Error('名字不能为空')
  const { error } = await cloud.database.from(MEMBER_TABLE).update({ name: clean }).eq('uid', uid)
  if (error) throw error
}

/** 成员列表（RLS 只允许 owner 看到别人的行，普通成员只会拿到自己那行） */
export async function listMembers(): Promise<MemberRow[]> {
  const { data, error } = await cloud.database
    .from(MEMBER_TABLE)
    .select('uid, role, status, name, identity, phone_tail, phone_full, created_at')
    .order('created_at', { ascending: true })
  if (error) throw error
  return (data as MemberRow[] | null) ?? []
}

/** 批准某个申请 */
export async function approveMember(uid: string): Promise<void> {
  const { error } = await cloud.database.from(MEMBER_TABLE).update({ status: 'active' }).eq('uid', uid)
  if (error) throw error
}

/** 拒绝某个申请（保留行，对方可再次申请） */
export async function rejectMember(uid: string): Promise<void> {
  const { error } = await cloud.database.from(MEMBER_TABLE).update({ status: 'rejected' }).eq('uid', uid)
  if (error) throw error
}

/** 移出团队：删行，对方下一次请求就会被数据库拒绝 */
export async function removeMember(uid: string): Promise<void> {
  const { error } = await cloud.database.from(MEMBER_TABLE).delete().eq('uid', uid)
  if (error) throw error
}
