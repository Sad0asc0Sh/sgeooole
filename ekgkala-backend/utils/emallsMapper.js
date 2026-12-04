/**
 * نگاشت محصول به ردیف فید ایمالز (Emalls)
 *
 * قرارداد این فید عیناً بر اساس مستند «راهنمای ایجاد صفحه معرفی محصولات به ایمالز» است:
 *   GET / POST  /list?page=1&item_per_page=50  →  JSON
 *
 * هر محصول «فعال» دقیقاً یک ردیف دارد؛ برای محصولات متغیر، ردیف با تنوع کانونیکال
 * (ارزان‌ترین تنوع موجود) ساخته می‌شود. شناسه‌ی هر ردیف `productCode` است — همان
 * شناسه‌ای که در فید ترب هم به‌عنوان page_unique منتشر می‌شود — تا یک محصول در
 * هر دو پلتفرم با یک شناسه‌ی ثابت و قابل ردیابی شناخته شود.
 *
 * قیمت و موجودی با همان موتور قیمت‌گذاری فید ترب (`getPricing` + کمپین‌های فعال)
 * محاسبه می‌شود تا قیمت نمایش‌داده‌شده در سایت، ترب و ایمالز همیشه یکسان باشد.
 */

const {
  buildPageUrl,
  getCanonicalVariant,
  getPricing,
  stripHtml,
} = require('./torobMapper')

const DEFAULT_CATEGORY = 'متفرقه'

const absoluteUrl = (url) => {
  const value = String(url || '').trim()
  if (!value) return ''
  if (/^https?:\/\//i.test(value)) return value
  const base = String(process.env.FRONTEND_URL || process.env.BASE_URL || '').replace(/\/$/, '')
  return base ? `${base}${value.startsWith('/') ? '' : '/'}${value}` : value
}

const productImages = (product, variant = null) => {
  const variantImages = Array.isArray(variant?.images) ? variant.images : []
  const source = variantImages.length > 0 ? variantImages : Array.isArray(product?.images) ? product.images : []
  return source
    .map((image) => absoluteUrl(typeof image === 'string' ? image : image?.url))
    .filter(Boolean)
}

const optionValue = (variant, pattern) => {
  if (!Array.isArray(variant?.options)) return null
  const option = variant.options.find(
    (item) => item && typeof item === 'object' && pattern.test(String(item.name || '')),
  )
  return option ? String(option.value || '').trim() || null : null
}

const getColor = (variant) => optionValue(variant, /رنگ|color/i)
const getVariantGuarantee = (variant) => optionValue(variant, /گارانتی|ضمانت|warranty/i)

/**
 * ساخت یک ردیف ایمالز برای یک محصول.
 * @returns {object|null} null یعنی محصول نباید در فید باشد (غیرفعال، مستثنی، بدون تصویر)
 */
const mapEmallsProduct = (product, variant = null, campaignContext = null) => {
  if (!product || product.isActive !== true || product.excludeFromEmalls === true) return null

  const isVariable = product?.productType === 'variable'
  const canonicalVariant =
    variant || (isVariable ? getCanonicalVariant(product, campaignContext) : null)

  const images = productImages(product, canonicalVariant)
  if (images.length === 0) return null

  const pricing = getPricing(product, canonicalVariant, new Date(), campaignContext)
  const price = Math.max(0, Math.round(Number(pricing.currentPrice) || 0))
  // قیمت صفر یعنی محصول قابل مقایسه/فروش نیست؛ چنین ردیفی از فید ایمالز حذف می‌شود
  // تا در سایت مقایسه‌قیمت به‌صورت «۰ تومان» نمایش داده نشود.
  if (price <= 0) return null
  const stock = isVariable && canonicalVariant ? Number(canonicalVariant.stock) : Number(product?.stock)
  const inStock = Boolean(price > 0 && stock > 0)

  const title = stripHtml(product?.name).slice(0, 512) || String(product?.name || '').slice(0, 512)
  if (!title) return null

  return {
    title,
    id: String(product?.productCode || product?._id || '').toUpperCase(),
    price,
    old_price: pricing.oldPrice != null && Number(pricing.oldPrice) > price ? Math.round(Number(pricing.oldPrice)) : null,
    category: String(product?.category?.name || DEFAULT_CATEGORY).slice(0, 512),
    image: images[0],
    color: getColor(canonicalVariant) || '',
    guarantee: String(product?.guarantee || getVariantGuarantee(canonicalVariant) || '').slice(0, 512),
    is_available: inStock,
    url: encodeURI(buildPageUrl(product)),
  }
}

/**
 * تبدیل محصول به آرایه‌ی ردیف‌های ایمالز (۰ یا ۱ ردیف).
 * محصولات بدون تصویر حذف می‌شوند چون فیلد `image` در مستند ایمالز الزامی است.
 */
const flattenProductForEmalls = (product, campaignContext = null) => {
  const row = mapEmallsProduct(product, null, campaignContext)
  return row ? [row] : []
}

module.exports = {
  DEFAULT_CATEGORY,
  absoluteUrl,
  flattenProductForEmalls,
  getColor,
  mapEmallsProduct,
  productImages,
}
