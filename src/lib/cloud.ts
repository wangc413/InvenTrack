import { createWorkBuddyCloud } from '@tencent-ai/workbuddy-cloud-sdk'
import { getShareCode } from './sharecode'

/**
 * 云服务客户端（单例）。
 * 这些是 publicConfig，可安全打包进前端代码；
 * endpoint 不能写死、不能从 location/env 取，必须来自激活时返回的 publicConfig。
 */
export const cloud = createWorkBuddyCloud({
  endpoint: 'https://wbapp-cwlugqnxazzmpqy5eq3r8g.app.workbuddy.host',
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_CwLuGQnxaZZmpqy5Eq3R8G_gZr34vGEYvTETbkxjsqPY0NxqsbdT3aW',
})

/** 整库快照表：所有数据存成一个 JSON 文档，多人读写同一份 */
export const SNAPSHOT_TABLE = 'snapshot'

/** 快照行的固定 id */
export const SNAPSHOT_ID = 'team-snapshot'

/** 当前是否已登录 */
export async function isSignedIn(): Promise<boolean> {
  const { data, error } = await cloud.auth.getSession()
  return !error && !!data
}

/**
 * 手机号短信验证码登录 —— 发码。
 * 手机端的主要登录方式：微信扫码必须靠另一台设备扫，手机自己扫自己不行。
 * 注意：短信按条计费，且需在云服务管理页开启「手机登录」开关；短信签名为平台固定的
 * 【workbuddy】不可自定义。电脑端默认走微信扫码，不产生短信费用。
 */
export async function sendSmsCode(
  phone: string,
): Promise<{ verificationId?: string; isExistingUser?: boolean; error?: string }> {
  const { data, error } = await cloud.auth.sendOtp({ phone })
  if (error) return { error: error.message }
  return { verificationId: data?.verificationId, isExistingUser: data?.isExistingUser }
}

/** 手机号短信验证码登录 —— 验码并登录。成功返回 true */
export async function verifySmsCode(params: {
  phone: string
  verificationId: string
  token: string
  isExistingUser: boolean
}): Promise<{ ok: boolean; error?: string }> {
  const { data, error } = await cloud.auth.verifyOtp({
    phone: params.phone,
    verificationId: params.verificationId,
    token: params.token,
    isExistingUser: params.isExistingUser,
  })
  if (error) return { ok: false, error: error.message }
  return { ok: !!data }
}

/** 发起微信扫码登录（网页 OAuth）：返回授权 URL，调用方负责 location.assign 跳转 */
export async function startWechatLogin(): Promise<{ url?: string; error?: string }> {
  // 回调地址必须带回 sharecode，否则微信跳回时网关会 403「链接不完整」
  const redirectTo = `${location.origin}${location.pathname}?sharecode=${encodeURIComponent(getShareCode())}`
  const { data, error } = await cloud.auth.signInWithOAuth({
    provider: 'wechat',
    redirectTo,
  })
  if (error) return { error: error.message }
  return { url: data?.url }
}

/** 处理微信登录回调（应用启动时调用）。成功返回 session，失败返回错误信息 */
export async function handleWechatCallback(): Promise<{ ok: boolean; error?: string }> {
  const { data: session, error } = await cloud.auth.handleWechatWebCallback()
  if (error) return { ok: false, error: error.message }
  if (session) {
    // 清掉一次性 code/state，避免刷新时重放已消费的 code
    try {
      const url = new URL(location.href)
      if (url.searchParams.has('code') || url.searchParams.has('state')) {
        url.searchParams.delete('code')
        url.searchParams.delete('state')
        url.searchParams.delete('provider')
        history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
      }
    } catch {
      /* 忽略 */
    }
    return { ok: true }
  }
  return { ok: false }
}

/** 退出登录 */
export async function signOut(): Promise<void> {
  await cloud.auth.signOut()
}

/** 读取整库快照 */
export async function loadSnapshot(): Promise<Record<string, unknown> | null> {
  const { data, error } = await cloud.database
    .from(SNAPSHOT_TABLE)
    .select('data')
    .eq('id', SNAPSHOT_ID)
    .maybeSingle()
  if (error) throw error
  const raw = data?.data
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
}

/** 写入整库快照（upsert：有则更新，无则新建） */
export async function saveSnapshot(doc: Record<string, unknown>): Promise<void> {
  const { error } = await cloud.database.from(SNAPSHOT_TABLE).upsert({
    id: SNAPSHOT_ID,
    data: doc,
  })
  if (error) throw error
}
