const assert = require('assert')
const { flattenProduct } = require('../utils/torobMapper')
const { flattenProductForEmalls, mapEmallsProduct } = require('../utils/emallsMapper')
const {
  DEFAULT_ITEM_PER_PAGE,
  MAX_ITEM_PER_PAGE,
  buildEmallsPage,
  parseFeedParams,
} = require('../controllers/emallsController')
const { emallsAuth } = require('../middleware/emallsAuth')

process.env.FRONTEND_URL = 'https://www.ekgkala.ir/'

const product = {
  _id: '123',
  productCode: 'KY-0000001',
  slug: 'test-product',
  name: 'Test product',
  description: '<p> A <strong>description</strong> </p>',
  productType: 'variable',
  isActive: true,
  isSpecialOffer: true,
  discount: 10,
  compareAtPrice: 1500,
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-02T00:00:00.000Z',
  category: { name: 'Test category' },
  brand: { name: 'Test brand' },
  guarantee: '12 months',
  images: [{ url: 'https://cdn.example/product.jpg' }],
  variants: [
    { _id: '507f1f77bcf86cd799439011', price: 1200, stock: 2, options: [{ name: 'Color', value: 'Blue' }], images: [{ url: 'https://cdn.example/blue.jpg' }] },
    { _id: '507f1f77bcf86cd799439012', price: 1500, stock: 5, options: [{ name: 'Color', value: 'Red' }], images: [{ url: 'https://cdn.example/red.jpg' }] },
  ],
}

const rows = flattenProductForEmalls(product)

// قرارداد: هر محصول دقیقاً یک ردیف دارد و شناسه همان productCode فید ترب است
assert.strictEqual(rows.length, 1)
const row = rows[0]
assert.strictEqual(row.id, 'KY-0000001')
assert.strictEqual(row.title, 'Test product')
assert.strictEqual(row.category, 'Test category')
assert.strictEqual(row.image, 'https://cdn.example/blue.jpg')
assert.strictEqual(row.color, 'Blue')
assert.strictEqual(row.guarantee, '12 months')
assert.strictEqual(row.is_available, true)
assert.strictEqual(row.url, 'https://www.ekgkala.ir/product/ky-0000001/test-product')
assert.deepStrictEqual(Object.keys(row), [
  'title', 'id', 'price', 'old_price', 'category', 'image', 'color', 'guarantee', 'is_available', 'url',
])

// قیمت ایمالز دقیقاً برابر قیمت فید ترب (و سایت) است
const torobRow = flattenProduct(product)[0]
assert.strictEqual(row.price, torobRow.current_price)
assert.strictEqual(row.old_price, torobRow.old_price)
assert.strictEqual(row.is_available, torobRow.availability)

// شناسه با تغییر _id تنوع‌ها (ذخیره‌ی دوباره در ادمین) ثابت می‌ماند
const reSaved = { ...product, variants: product.variants.map((v, i) => ({ ...v, _id: `60000000000000000000000${i}` })) }
assert.strictEqual(flattenProductForEmalls(reSaved)[0].id, row.id)

// محصول بدون تصویر، غیرفعال و مستثنی در فید نیست
assert.deepStrictEqual(flattenProductForEmalls({ ...product, images: [], variants: [] }), [])
assert.deepStrictEqual(flattenProductForEmalls({ ...product, isActive: false }), [])
assert.deepStrictEqual(flattenProductForEmalls({ ...product, excludeFromEmalls: true }), [])

// محصول ساده: قیمت/موجودی از فیلدهای خودش و تصویر نسبی مطلق می‌شود
const simple = {
  ...product,
  productType: 'simple',
  price: 900,
  stock: 3,
  discount: 0,
  compareAtPrice: null,
  variants: [],
  images: [{ url: '/uploads/simple.jpg' }],
  category: null,
  guarantee: '',
}
const simpleRow = flattenProductForEmalls(simple)[0]
assert.strictEqual(simpleRow.price, 900)
assert.strictEqual(simpleRow.old_price, null)
assert.strictEqual(simpleRow.is_available, true)
assert.strictEqual(simpleRow.image, 'https://www.ekgkala.ir/uploads/simple.jpg')
assert.strictEqual(simpleRow.category, 'متفرقه')
assert.strictEqual(simpleRow.color, '')
assert.strictEqual(simpleRow.guarantee, '')

// محصول بدون موجودی با is_available: false (نه حذف از فید)
const outOfStock = mapEmallsProduct({ ...simple, stock: 0 })
assert.strictEqual(outOfStock.is_available, false)

// محصول با قیمت صفر در فید ایمالز نیست (به‌جای نمایش «۰ تومان»)
assert.deepStrictEqual(flattenProductForEmalls({ ...simple, price: 0 }), [])

// صفحه‌بندی استاندارد ایمالز
const feed = Array.from({ length: 5 }, (_, i) => ({ ...row, id: `KY-000000${i}` }))
const page2 = buildEmallsPage(feed, 2, 2)
assert.strictEqual(page2.success, true)
assert.strictEqual(page2.total_items, 5)
assert.strictEqual(page2.pages_count, 3)
assert.strictEqual(page2.item_per_page, 2)
assert.strictEqual(page2.page_num, 2)
assert.strictEqual(page2.products.length, 2)
assert.strictEqual(page2.products[0].id, 'KY-0000002')

const beyond = buildEmallsPage(feed, 9, 2)
assert.strictEqual(beyond.products.length, 0)
assert.strictEqual(beyond.total_items, 5)

const empty = buildEmallsPage([], 1, 50)
assert.strictEqual(empty.products.length, 0)
assert.strictEqual(empty.pages_count, 0)
assert.strictEqual(empty.total_items, 0)

// پارامترهای صفحه‌بندی و نام‌های جایگزین
assert.deepStrictEqual(parseFeedParams({ page: '2', item_per_page: '50' }), { page: 2, itemPerPage: 50 })
assert.deepStrictEqual(parseFeedParams({ size: '20' }), { page: 1, itemPerPage: 20 })
assert.deepStrictEqual(parseFeedParams({ page_num: '3', per_page: '10' }), { page: 3, itemPerPage: 10 })
assert.deepStrictEqual(parseFeedParams({}), { page: 1, itemPerPage: DEFAULT_ITEM_PER_PAGE })
assert.strictEqual(parseFeedParams({ item_per_page: '9999' }).itemPerPage, MAX_ITEM_PER_PAGE)
assert.strictEqual(parseFeedParams({ page: '0' }).page, 1)

// توکن اختیاری ایمالز
const runAuth = (token, providedToken) => {
  const previous = process.env.EMALLS_FEED_TOKEN
  process.env.EMALLS_FEED_TOKEN = token
  let statusCode = 200
  let body = null
  const req = { query: providedToken ? { token: providedToken } : {}, headers: {} }
  const res = {
    status(code) { statusCode = code; return this },
    json(payload) { body = payload; return this },
  }
  let passed = false
  emallsAuth(req, res, () => { passed = true })
  process.env.EMALLS_FEED_TOKEN = previous
  return { passed, statusCode, body }
}

assert.strictEqual(runAuth('', '').passed, true)
assert.strictEqual(runAuth('secret', 'secret').passed, true)
assert.strictEqual(runAuth('secret', 'wrong').passed, false)
assert.strictEqual(runAuth('secret', 'wrong').statusCode, 401)
assert.strictEqual(runAuth('secret', '').statusCode, 401)

console.log('Emalls feed tests passed')
