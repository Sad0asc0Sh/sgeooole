const express = require('express')
const { getList, emallsRequestLogger } = require('../controllers/emallsController')

const router = express.Router()

// مستند ایمالز: GET/POST /list?page=1&item_per_page=50
// مسیر /products هم به‌عنوان نام قدیمی‌تر (سازگار با پلاگین‌های ووکامرس) نگه داشته شده است.
for (const path of ['/list', '/products']) {
  router.get(path, emallsRequestLogger, getList)
  router.post(path, emallsRequestLogger, getList)
}

module.exports = router
