const crypto = require('crypto')

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a || ''))
  const right = Buffer.from(String(b || ''))
  if (left.length === 0 || left.length !== right.length) return false
  return crypto.timingSafeEqual(left, right)
}

const extractToken = (req) => {
  const query = req.query || {}
  const header = req.headers || {}
  const bearer = String(header.authorization || '').match(/^Bearer\s+(.+)$/i)
  return (
    query.token ||
    query.access_token ||
    query.shop_token ||
    header['x-emalls-token'] ||
    (bearer ? bearer[1] : '')
  )
}

/**
 * احراز هویت اختیاری فید ایمالز.
 *
 * مستند ایمالز برای صفحه‌ی معرفی محصولات، احراز هویت اجباری تعریف نکرده است؛ اما
 * پنل فروشگاه می‌تواند آدرس فید را با یک توکن اشتراکی در اختیار ایمالز بگذارد.
 * اگر `EMALLS_FEED_TOKEN` در محیط تنظیم شده باشد، درخواست بدون توکن صحیح با 401
 * رد می‌شود؛ در غیر این صورت فید باز است (رفتار پیش‌فرض و سازگار با راه‌اندازی سریع).
 */
function emallsAuth(req, res, next) {
  const configuredToken = String(process.env.EMALLS_FEED_TOKEN || '').trim()
  if (!configuredToken) {
    req.emalls = { authenticated: false }
    return next()
  }

  const providedToken = extractToken(req)
  if (!providedToken || !safeEqual(providedToken, configuredToken)) {
    return res.status(401).json({ success: false, error: 'invalid emalls token' })
  }

  req.emalls = { authenticated: true }
  return next()
}

module.exports = { emallsAuth, extractToken, safeEqual }
