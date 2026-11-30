import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import AccessGate from './components/AccessGate'
import { handleWechatCallback } from './lib/cloud'
import { withShareCode } from './lib/sharecode'

// 注册 service worker，首次打开后缓存整个应用，之后断网也能开、秒开。
// 只在正式环境（生产构建）注册，开发时用 vite 自己起服务，避免缓存捣乱。
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(withShareCode('./sw.js')).catch(() => undefined)
    // 检测到新版本 SW 接管后，自动刷新一次，让用户拿到最新代码
    let reloading = false
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return
      reloading = true
      window.location.reload()
    })
  })
}

/**
 * 启动顺序很重要：
 *  1. 先把微信登录回调处理完（带 ?code= 跳回来时），否则准入闸门会先判定成「未登录」；
 *  2. 再渲染闸门。闸门校验通过后才初始化数据层、拉取云端快照。
 *
 * 未登录 / 未授权的人停在闸门页，不会触发 initStore，也就不会出现
 * 「云端读到空 → 把本地种子推上去」这类误操作。
 */
async function boot() {
  try {
    const url = new URL(location.href)
    if (url.searchParams.has('code')) {
      await handleWechatCallback()
    }
  } catch {
    /* 回调失败就按未登录处理，闸门会给出登录页 */
  }

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <AccessGate>
        <App />
      </AccessGate>
    </StrictMode>,
  )
}

void boot()
