const logger = require('../utils/logger')
const { getEmallsFeed } = require('../jobs/emallsFeedCache')

const DEFAULT_ITEM_PER_PAGE = 50
const MAX_ITEM_PER_PAGE = 200

const firstValue = (value) => (Array.isArray(value) ? value[0] : value)

const positiveInt = (value, fallback) => {
  const parsed = Number.parseInt(firstValue(value), 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * پارامترهای صفحه‌بندی را از query (GET) یا body (POST) می‌خواند.
 * علاوه بر نام‌های مستند ایمالز (`page`, `item_per_page`)، نام‌های رایج قدیمی‌تر
 * (`page_num`, `size`, `per_page`) هم پذیرفته می‌شوند تا اتصال بدون تنظیم اضافه کار کند.
 */
const parseFeedParams = (source = {}) => {
  const page =
    positiveInt(source.page, null) ||
    positiveInt(source.page_num, null) ||
    1
  const requestedPerPage =
    positiveInt(source.item_per_page, null) ||
    positiveInt(source.size, null) ||
    positiveInt(source.per_page, null) ||
    DEFAULT_ITEM_PER_PAGE
  return {
    page,
    itemPerPage: Math.min(requestedPerPage, MAX_ITEM_PER_PAGE),
  }
}

/** ساخت پاسخ استاندارد ایمالز از یک فید آماده (تابع خالص برای تست). */
const buildEmallsPage = (feed, page = 1, itemPerPage = DEFAULT_ITEM_PER_PAGE) => {
  const safeFeed = Array.isArray(feed) ? feed : []
  const perPage = Math.min(Math.max(1, Number(itemPerPage) || DEFAULT_ITEM_PER_PAGE), MAX_ITEM_PER_PAGE)
  const safePage = Math.max(1, Number(page) || 1)
  const total = safeFeed.length
  const start = (safePage - 1) * perPage
  const products = safeFeed.slice(start, start + perPage)

  return {
    success: true,
    products,
    total_items: total,
    pages_count: total === 0 ? 0 : Math.ceil(total / perPage),
    item_per_page: perPage,
    page_num: safePage,
  }
}

const emallsRequestLogger = (req, res, next) => {
  const started = Date.now()
  res.on('finish', () => {
    logger.info('[EMALLS] Feed request', {
      ip: req.ip,
      method: req.method,
      page: res.locals.emallsPage,
      itemPerPage: res.locals.emallsItemPerPage,
      products: res.locals.emallsProductCount || 0,
      queryKeys: Object.keys(req.query || {}).slice(0, 12),
      statusCode: res.statusCode,
      durationMs: Date.now() - started,
    })
  })
  next()
}

const getList = async (req, res, next) => {
  try {
    const source = req.method === 'POST' && req.body && typeof req.body === 'object'
      ? { ...req.query, ...req.body }
      : req.query
    const { page, itemPerPage } = parseFeedParams(source)
    const feed = await getEmallsFeed()
    const payload = buildEmallsPage(feed, page, itemPerPage)

    res.locals.emallsPage = payload.page_num
    res.locals.emallsItemPerPage = payload.item_per_page
    res.locals.emallsProductCount = payload.products.length
    return res.json(payload)
  } catch (error) {
    return next(error)
  }
}

module.exports = {
  DEFAULT_ITEM_PER_PAGE,
  MAX_ITEM_PER_PAGE,
  buildEmallsPage,
  emallsRequestLogger,
  getList,
  parseFeedParams,
}
