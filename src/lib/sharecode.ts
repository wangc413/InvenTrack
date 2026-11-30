/**
 * 发布链接的分享码。
 *
 * 云平台网关的逻辑：带 `?sharecode=xxx` 的请求会下发 `__wb_rsc` Cookie，
 * 之后所有静态资源 / API 请求靠这个 Cookie 放行；没带 sharecode 又没有 Cookie
 * 的请求一律 403「链接不完整」。
 *
 * 手机端从主屏幕 PWA 启动、从 Service Worker 缓存恢复、或系统清掉 Cookie 时，
 * HTML 能显示但里面的 ./assets/*.js 全部 403，页面就永远卡在首屏占位。
 * 所以凡是前端自己发起的同源 URL，都主动补上 sharecode，不依赖 Cookie 是否还在。
 *
 * 兜底常量来自发布返回的 shareLink（该应用的分享码是固定的）。
 */
const FALLBACK_SHARECODE = '7OKMF6TKZ7'

export function getShareCode(): string {
  try {
    return new URLSearchParams(location.search).get('sharecode') || FALLBACK_SHARECODE
  } catch {
    return FALLBACK_SHARECODE
  }
}

/** 给同源相对 URL 补上 sharecode 参数 */
export function withShareCode(url: string): string {
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}sharecode=${encodeURIComponent(getShareCode())}`
}
