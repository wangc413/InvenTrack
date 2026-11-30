import { useEffect, useState } from 'react'
import { Icon, toast } from './UI'
import { sendSmsCode, startWechatLogin, verifySmsCode } from '../lib/cloud'
import { getShareCode } from '../lib/sharecode'

/**
 * 是否手机 / 平板。
 * 微信网页登录是「二维码授权」，必须由另一台设备的微信来扫；同一台手机
 * 显示二维码后自己扫自己（含截图存到相册再识别）微信都不允许。
 * 所以手机端把短信验证码登录放到主位，微信扫码降级为「有第二台设备时」的备选。
 * iPadOS 13+ 会把 UA 伪装成 Mac，用触屏点数兜底。
 */
export const IS_MOBILE = (() => {
  try {
    if (/Android|iPhone|iPad|iPod|Mobile|MicroMessenger|Windows Phone/i.test(navigator.userAgent)) return true
    return navigator.maxTouchPoints > 1 && window.innerWidth < 1024
  } catch {
    return false
  }
})()

/**
 * 准入页的登录面板。
 * 只在「没有有效登录态」时出现，是应用的第一屏——不再藏在数据页里，
 * 因为加锁之后未登录的人根本进不到数据页。
 */
export default function LoginPanel({ onSuccess }: { onSuccess: () => void }) {
  const [mode, setMode] = useState<'home' | 'phone'>('home')
  const [loggingIn, setLoggingIn] = useState(false)

  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [smsVerificationId, setSmsVerificationId] = useState('')
  const [smsIsExistingUser, setSmsIsExistingUser] = useState(false)
  const [sendingSms, setSendingSms] = useState(false)
  const [smsCountdown, setSmsCountdown] = useState(0)

  /** 验证码倒计时 */
  useEffect(() => {
    if (smsCountdown <= 0) return
    const t = setTimeout(() => setSmsCountdown((v) => v - 1), 1000)
    return () => clearTimeout(t)
  }, [smsCountdown])

  /** 微信扫码登录（手机端点这个会提示需要第二台设备） */
  const doWechatLogin = async () => {
    setLoggingIn(true)
    try {
      const r = await startWechatLogin()
      if (r.error) toast(r.error)
      else if (r.url) location.assign(r.url)
    } catch {
      toast('登录失败，请重试')
    } finally {
      setLoggingIn(false)
    }
  }

  /** 复制带 sharecode 的完整链接：方便发到电脑 / 另一台设备打开 */
  const doCopyLink = async () => {
    const url = `${location.origin}${location.pathname}?sharecode=${encodeURIComponent(getShareCode())}`
    try {
      await navigator.clipboard.writeText(url)
      toast('完整链接已复制，可发到电脑或其他设备打开')
    } catch {
      window.prompt('复制下面的完整链接：', url)
    }
  }

  /** 发送短信验证码 */
  const doSendSms = async () => {
    if (!/^1\d{10}$/.test(phone.trim())) {
      toast('请输入正确的 11 位手机号')
      return
    }
    setSendingSms(true)
    try {
      const r = await sendSmsCode(phone.trim())
      if (r.error) {
        toast(r.error)
        return
      }
      setSmsVerificationId(r.verificationId ?? '')
      setSmsIsExistingUser(r.isExistingUser ?? false)
      toast('验证码已发送，请查收短信')
      setSmsCountdown(60)
    } catch {
      toast('发送失败，请重试')
    } finally {
      setSendingSms(false)
    }
  }

  /** 验证码登录 */
  const doSmsLogin = async () => {
    if (!smsVerificationId) {
      toast('请先获取验证码')
      return
    }
    if (!code.trim()) {
      toast('请输入验证码')
      return
    }
    setLoggingIn(true)
    try {
      const r = await verifySmsCode({
        phone: phone.trim(),
        verificationId: smsVerificationId,
        token: code.trim(),
        isExistingUser: smsIsExistingUser,
      })
      if (!r.ok) {
        toast(r.error ?? '验证码错误')
        return
      }
      toast('登录成功')
      onSuccess()
    } catch {
      toast('登录失败，请重试')
    } finally {
      setLoggingIn(false)
    }
  }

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

        {mode === 'home' ? (
          <>
            <h1 className="gate-title">登录后开始使用</h1>
            <p className="gate-sub">这个应用只对团队成员开放，登录后由管理员授权</p>

            {IS_MOBILE ? (
              <>
                <button className="btn primary gate-main" onClick={() => setMode('phone')}>
                  手机号验证码登录
                </button>
                <div className="gate-alt">
                  <button type="button" onClick={doWechatLogin} disabled={loggingIn}>
                    仍用微信扫码（需第二台设备）
                  </button>
                  <span className="gate-sep">·</span>
                  <button type="button" onClick={doCopyLink}>
                    复制完整链接
                  </button>
                </div>
              </>
            ) : (
              <>
                <button className="btn primary gate-main" onClick={doWechatLogin} disabled={loggingIn}>
                  <Icon name="scan" size={19} />
                  {loggingIn ? '正在跳转…' : '微信扫码登录'}
                </button>
                <div className="gate-alt">
                  <span>推荐使用微信，无需记账号</span>
                  <button type="button" onClick={() => setMode('phone')}>
                    使用手机号登录
                  </button>
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <h1 className="gate-title">手机号登录</h1>
            <p className="gate-sub">验证码将发送至你的手机，首次登录自动注册</p>

            <div className="login-field">
              <label htmlFor="gate-phone">手机号</label>
              <div className="login-control">
                <span className="login-prefix">+86</span>
                <span className="login-divider-v" />
                <input
                  id="gate-phone"
                  className="login-input"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="tel"
                  maxLength={11}
                  placeholder="请输入手机号"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value.replace(/\D/g, ''))}
                />
                {phone.length > 0 && (
                  <button className="login-clear" type="button" aria-label="清空" onClick={() => setPhone('')}>
                    ×
                  </button>
                )}
              </div>
            </div>

            <div className="login-field">
              <label htmlFor="gate-code">验证码</label>
              <div className="login-control">
                <input
                  id="gate-code"
                  className="login-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="请输入验证码"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                />
                <button
                  className="login-code-btn"
                  type="button"
                  onClick={doSendSms}
                  disabled={sendingSms || smsCountdown > 0}
                >
                  {smsCountdown > 0 ? `${smsCountdown}s 后重发` : sendingSms ? '发送中…' : '获取验证码'}
                </button>
              </div>
            </div>

            <button className="btn primary login-submit" onClick={doSmsLogin} disabled={loggingIn}>
              {loggingIn ? '登录中…' : '登录'}
            </button>

            <div className="gate-alt">
              <button type="button" onClick={() => setMode('home')}>
                返回其他登录方式
              </button>
            </div>

            <div className="gate-note">
              {IS_MOBILE
                ? '一次登录长期有效；若收不到短信，请让管理员确认「手机登录」开关'
                : '短信由平台发送，可能产生少量费用'}
            </div>
          </>
        )}

        <div className="gate-foot">登录后与团队共享同一份数据</div>
      </div>
    </div>
  )
}
