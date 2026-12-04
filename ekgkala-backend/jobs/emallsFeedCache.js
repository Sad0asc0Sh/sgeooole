const Product = require('../models/Product')
const redis = require('../utils/redis')
const { flattenProductForEmalls } = require('../utils/emallsMapper')
const { getActiveSalesCampaignContext } = require('../services/pricingService')

// ثبت صریح مدل‌های Mongoose برای جلوگیری از خطای MissingSchemaError در populate
require('../models/Category')
require('../models/Brand')
require('../models/Sale')

const CACHE_KEY = 'emalls:feed:v1'
const ttlSeconds = () => Math.max(1, Number.parseInt(process.env.EMALLS_FEED_CACHE_TTL_SECONDS, 10) || 600)

const byCreationOrder = (a, b) =>
  new Date(a.createdAt || 0) - new Date(b.createdAt || 0) ||
  String(a.productCode || a._id || '').localeCompare(String(b.productCode || b._id || ''))

const buildEmallsFeed = (products, campaignContext = null) =>
  [...products]
    .sort(byCreationOrder)
    .flatMap((product) => flattenProductForEmalls(product, campaignContext))

const rebuildEmallsFeed = async () => {
  const [products, campaignContext] = await Promise.all([
    Product.find({ isActive: true, excludeFromEmalls: { $ne: true } })
      .populate('category', 'name')
      .populate('brand', 'name')
      .lean(),
    getActiveSalesCampaignContext(new Date()),
  ])
  const feed = buildEmallsFeed(products, campaignContext)
  await redis.setCache(CACHE_KEY, feed, ttlSeconds())
  return feed
}

const getEmallsFeed = async () => {
  const cached = await redis.getCache(CACHE_KEY)
  if (cached) {
    try {
      const parsed = JSON.parse(cached)
      if (Array.isArray(parsed)) return parsed
    } catch (_) {
      // در صورت خرابی محتوای کش، فید مجدداً ساخته می‌شود
    }
  }
  return rebuildEmallsFeed()
}

/** حذف کش فید؛ در اولین درخواست بعدی، فید تازه ساخته می‌شود. */
const invalidateEmallsFeed = () => redis.deleteCache(CACHE_KEY)

module.exports = {
  CACHE_KEY,
  buildEmallsFeed,
  getEmallsFeed,
  invalidateEmallsFeed,
  rebuildEmallsFeed,
}
