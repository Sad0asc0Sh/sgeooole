const express = require('express')
const mongoose = require('mongoose')
const cors = require('cors')
const path = require('path')
const compression = require('compression')
const helmet = require('helmet')
const rateLimit = require('express-rate-limit')
const { getClientIp } = require('./utils/clientIp')
const mongoSanitize = require('express-mongo-sanitize')
const crypto = require('crypto')
// SECURITY: xss-clean removed - using express-validator for input validation instead
// const xss = require('xss-clean') // DEPRECATED - removed for security
const hpp = require('hpp')
require('dotenv').config({ path: path.join(__dirname, '.env') })

// ============================================
// SECURITY: Enhanced Security Middlewares
// ============================================
const { noSqlInjectionPrevention } = require('./middleware/noSqlInjection')
const { securityLogger, accessLogger } = require('./middleware/securityLogger')
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler')
const { checkProductAccess } = require('./middleware/accessControl')
const { checkIpBlocklist } = require('./middleware/ipBlocklist')

// SECURITY: Silence console.log/info/debug in production
// Must be loaded AFTER dotenv to read NODE_ENV
require('./utils/productionConsole')

const app = express()

// ============================================
// SECURITY: IP Blocklist & Reverse Proxy
// ============================================
app.set('trust proxy', 1)
app.use(checkIpBlocklist)

// ============================================
// Request ID (Correlation ID)
// - Uses client-provided x-request-id when present
// - Generates one otherwise and returns it as response header
// ============================================
app.use((req, res, next) => {
  const incomingId = req.headers['x-request-id']
  const isValidIncomingId = typeof incomingId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(incomingId.trim())
  const requestId = isValidIncomingId
    ? incomingId.trim()
    : crypto.randomUUID()

  req.id = requestId
  res.setHeader('x-request-id', requestId)
  next()
})

if (process.env.NODE_ENV === 'production') {
  console.log('Security mode: Production (stack traces hidden)')
}

// ============================================
// Helper: Parse and validate allowed origins from environment variables
// ============================================
const ALLOWED_ORIGIN_ENV_KEYS = [
  'CORS_ALLOWED_ORIGINS',
  'CLIENT_URL',
  'FRONTEND_URL',
  'ADMIN_URL',
]

const collectAllowedOriginInputs = () =>
  ALLOWED_ORIGIN_ENV_KEYS.map((key) => process.env[key]).filter(Boolean)

const parseAllowedOrigins = (rawInputs = []) => {
  const normalizedOrigins = new Set()
  const values = Array.isArray(rawInputs) ? rawInputs : [rawInputs]

  for (const rawValue of values) {
    if (!rawValue || typeof rawValue !== 'string') continue

    const candidates = rawValue
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)

    for (const candidate of candidates) {
      // Wildcard is handled separately by allowAllOrigins
      if (candidate === '*') continue

      try {
        const origin = new URL(candidate).origin
        normalizedOrigins.add(origin)
      } catch (e) {
        console.error(`⚠️ Invalid CORS origin "${candidate}" - skipping`)
      }
    }
  }

  return Array.from(normalizedOrigins)
}

const allowedOriginInputs = collectAllowedOriginInputs()

// Parse all configured origins once at startup
let clientUrls = []
try {
  clientUrls = parseAllowedOrigins(allowedOriginInputs)
  console.log('📋 Parsed allowed origins:', clientUrls.length > 0 ? clientUrls : ['(none - using localhost defaults)'])
} catch (e) {
  console.error('⚠️ Failed to parse allowed origins, using defaults:', e.message)
}

// CSP can be disabled via environment variable for debugging
const disableCSP = process.env.DISABLE_CSP === 'true'
if (disableCSP) {
  console.warn('⚠️ CSP is DISABLED via DISABLE_CSP=true - this is insecure!')
}

const helmetConfig = {
  crossOriginResourcePolicy: false, // allow loading images/assets from other origins
  contentSecurityPolicy: (process.env.NODE_ENV === 'production' && !disableCSP) ? {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"], // Required for some CSS
      imgSrc: ["'self'", "data:", "blob:"],
      fontSrc: ["'self'", "data:"],
      connectSrc: [
        "'self'",
        // Use parsed and validated URLs, fallback to allowing all HTTPS if none specified
        ...(clientUrls.length > 0
          ? clientUrls
          : ['https:', 'http://localhost:3000', 'http://localhost:3001', 'http://localhost:5173']),
      ],
      frameSrc: ["'none'"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: [],
    },
  } : false, // Disable CSP in development or when DISABLE_CSP=true
  hsts: {
    maxAge: 31536000, // 1 year
    includeSubDomains: true,
    preload: true,
  },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  noSniff: true, // X-Content-Type-Options: nosniff
  xssFilter: true,
  hidePoweredBy: true,
}
app.use(helmet(helmetConfig))

// ============================================
// 2. Rate Limiting
// ============================================

const rateLimitKey = (req) => getClientIp(req)

// Generous limiter for product browsing (public read-only endpoints)
// These endpoints are hit frequently during normal browsing
// SECURITY: user-agent bypass removed - it's forgeable by attackers
// If you need SSR bypass, use a secret internal header from Next.js
const productLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 200, // 200 requests per minute per IP for products
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { success: false, message: 'لطفاً چند ثانیه صبر کنید و دوباره تلاش کنید.' },
})
// Apply to product endpoints before general limiter
app.use('/api/products', productLimiter)

// Torob crawler traffic has its own limiter and is excluded from the general API bucket.
const torobLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'too many torob requests' },
})

// Emalls crawler traffic (product feed) has its own limiter too.
const emallsLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { success: false, error: 'too many emalls requests' },
})

// General API limiter
// SECURITY: user-agent bypass removed - it's forgeable
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5000, // increased limit to handle more requests per window
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  skip: (req) => {
    // Skip for product endpoints (already handled by productLimiter)
    if (req.path.startsWith('/products') || req.path.startsWith('/torob') || req.path.startsWith('/emalls')) return true;
    return false;
  },
  message: { success: false, message: 'تعداد درخواست‌های شما بیش از حد مجاز است، لطفاً ۱۵ دقیقه دیگر تلاش کنید.' },
})
app.use('/api', limiter)

// Strict limiter for login endpoints (5 requests per hour)
const loginLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  skip: (req) => req.method === 'OPTIONS', // Allow CORS preflight requests
  message: { success: false, message: 'تلاش‌های ورود بیش از حد مجاز است. لطفاً یک ساعت دیگر تلاش کنید.' },
})
app.use('/api/auth/login', loginLimiter)
app.use('/api/auth/admin/login', loginLimiter)
app.use('/api/auth/login-password', loginLimiter)

// Very strict limiter for OTP endpoints (10 requests per hour)
const otpLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  skip: (req) => req.method === 'OPTIONS', // Allow CORS preflight requests
  message: { success: false, message: 'تعداد درخواست‌های OTP بیش از حد مجاز است. لطفاً یک ساعت دیگر تلاش کنید.' },
})
app.use('/api/auth/send-otp', otpLimiter)
app.use('/api/auth/verify-otp', otpLimiter)
app.use('/api/auth/bind-mobile/send-otp', otpLimiter)
app.use('/api/auth/bind-mobile/verify', otpLimiter)
app.use('/api/auth/change-email/send-otp', otpLimiter)
app.use('/api/auth/change-email/verify', otpLimiter)

const captchaLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  skip: (req) => req.method === 'OPTIONS',
  message: { success: false, message: 'تعداد درخواست‌های دریافت کپچا بیش از حد مجاز است.' },
})
app.use('/api/auth/captcha', captchaLimiter)

// Password reset limiter (3 requests per hour)
const passwordResetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  skip: (req) => req.method === 'OPTIONS', // Allow CORS preflight requests
  message: { success: false, message: 'تعداد درخواست‌های بازنشانی رمز عبور بیش از حد مجاز است.' },
})
app.use('/api/auth/forgot-password', passwordResetLimiter)
app.use('/api/auth/admin/forgot-password', passwordResetLimiter)


// ============================================
// 3. Performance Middleware
// ============================================

// Response optimizer - adds timing headers
const { responseOptimizer } = require('./middleware/cache')
app.use(responseOptimizer)

// SECURITY (۴.۲.۰): فیلدهای محرمانهٔ قیمت‌گذاری (costPrice / hardFloorPrice / supplierQuotes) هرگز در پاسخ‌های API نمی‌آیند.
// باید قبل از تمام routeهای /api نصب شود تا res.json همهٔ آن‌ها (و کش) پاک‌سازی‌شده را بفرستد.
const { hideInternalPricingFields } = require('./middleware/hideInternalPricingFields')
app.use('/api', hideInternalPricingFields)

// Compression for all responses
app.use(compression({
  level: 6, // Good balance between speed and compression
  threshold: 512, // Compress anything above 512 bytes
  filter: (req, res) => {
    // SSE must remain uncompressed so tokens are flushed immediately through proxies.
    if (req.path.startsWith('/api/chat/stream')) return false
    // Backup archives are already gzip/AES-GCM compressed binary streams.
    if (
      req.path.startsWith('/api/backup/export') ||
      (req.path.startsWith('/api/backup/server/') && req.path.endsWith('/download'))
    ) {
      return false
    }
    // Don't compress if client doesn't want it.
    if (req.headers['x-no-compression']) return false
    // Always compress non-stream API responses.
    if (req.path.startsWith('/api')) return true
    return compression.filter(req, res)
  }
}))

// Cache static assets with aggressive caching
app.use('/uploads', (req, res, next) => {
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable') // 1 year
  res.setHeader('Vary', 'Accept-Encoding')
  next()
})

// ============================================
// 4. CORS Middleware
// ============================================
// استفاده از clientUrls که قبلاً parse شده (با اعتبارسنجی URL)
// به علاوه localhost ها برای development
const allowedOrigins = [
  ...clientUrls,
  // Localhost for development (ignored in production if clientUrls exist)
  ...(clientUrls.length === 0 ? [
    'http://localhost:5173',
    'http://localhost:3000',
    'http://localhost:3001',
  ] : []),
]

// Wildcard CORS is never permitted in production (never reflect arbitrary origins with credentials)
const allowAllOrigins =
  process.env.NODE_ENV !== 'production' &&
  allowedOriginInputs
    .flatMap((value) => (typeof value === 'string' ? value.split(',') : []))
    .map((value) => value.trim())
    .some((value) => value === '*')

// NOTE: Preview-deployment origin support removed (VPS deployment)

console.log('🌐 CORS Config:', {
  allowedOrigins: allowedOrigins.length > 0 ? allowedOrigins : '(none)',
  allowAllOrigins,
})

const corsOptions = {
  origin: (origin, callback) => {
    // ۱. اجازه به درخواست‌های داخلی یا ابزارهای تست (بدون origin)
    if (!origin) {
      return callback(null, true);
    }

    // ۲. اجازه اگر CLIENT_URL برابر '*' تنظیم شده باشد
    if (allowAllOrigins) {
      return callback(null, true);
    }

    // ۳. اجازه اگر دامنه در لیست مجاز باشد (exact match)
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    // مسدود شد - لاگ می‌گیریم که چه آدرسی مسدود شده
    console.error('🔴 CORS Blocked for Origin:', origin);
    const corsError = new Error('CORS_ORIGIN_DENIED')
    corsError.origin = origin
    callback(corsError)
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Origin', 'X-Requested-With', 'Content-Type', 'Accept', 'Authorization', 'Cache-Control', 'Pragma', 'X-Session-Id', 'X-Chat-Request-Id'],
  exposedHeaders: [
    'Content-Type',
    'Content-Length',
    'X-Request-Id',
    'Content-Disposition',
    'X-Backup-Filename',
    'X-Backup-Checksum',
    'X-Backup-Collections',
    'X-Backup-Documents',
  ],
  optionsSuccessStatus: 204,
  maxAge: 86400,
}

app.use(cors(corsOptions))
app.options('*', cors(corsOptions))

// Convert CORS callback errors to explicit JSON response (helps client-side debugging)
app.use((err, req, res, next) => {
  if (err && err.message === 'CORS_ORIGIN_DENIED') {
    return res.status(403).json({
      success: false,
      message: 'CORS origin is not allowed for this API',
      origin: err.origin || null,
    })
  }
  return next(err)
})

// Body Parser with Limits:
// Higher 15mb limit ONLY for product/CMS endpoints that receive rich HTML or metadata
app.use(
  ['/api/products', '/api/v1/admin/products', '/api/pages', '/api/blog'],
  express.json({ limit: '15mb' }),
  express.urlencoded({ extended: true, limit: '15mb' }),
)
// Tight 1mb limit everywhere else
app.use(express.json({ limit: '1mb' }))
app.use(express.urlencoded({ extended: true, limit: '1mb' }))

// ============================================
// 5. Data Sanitization & Security Middleware
// ============================================
// Run strict NoSQL & prototype-pollution rejection BEFORE mongoSanitize strips '$' keys
app.use(noSqlInjectionPrevention()) // Enhanced NoSQL injection prevention
app.use(mongoSanitize()) // NoSQL injection prevention (defense-in-depth)
// SECURITY NOTE: xss-clean removed - use express-validator for input sanitization
// XSS protection is handled by:
// 1. Helmet CSP headers (prevents inline script execution)
// 2. express-validator sanitization in route handlers
// 3. React/Next.js automatic output escaping on frontend
app.use(hpp()) // HTTP Parameter Pollution protection

// ============================================
// 6. Security Logging
// ============================================
// Log all requests in production for audit trail
if (process.env.NODE_ENV === 'production') {
  app.use(accessLogger)
}
// Security logging for sensitive endpoints
app.use('/api/auth', securityLogger('auth'))
app.use('/api/admin', securityLogger('admin'))
app.use('/api/users', securityLogger('user'))
app.use('/api/orders', securityLogger('order'))
app.use('/api/backup', securityLogger('backup'))

// Static Files
app.use('/uploads', express.static(path.join(__dirname, 'uploads')))

// Request Logger (Development)
if (process.env.NODE_ENV === 'development') {
  app.use((req, res, next) => {
    console.log(`${req.method} ${req.path}`)
    next()
  })
}

// ============================================
// Routes
// ============================================

// ============================================
// Health Check Endpoints (Secured)
// Public: Basic status only
// Admin: Detailed stats with authentication
// ============================================
const { getCacheStats } = require('./middleware/cache')

// Public health check - minimal info to prevent fingerprinting
app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    status: 'UP',
    timestamp: new Date().toISOString(),
  })
})

// Detailed health check - Admin only (requires auth token)
const { protect, optional, checkPermission, PERMISSIONS } = require('./middleware/auth')
const redis = require('./utils/redis')

app.get('/api/health/details', protect, checkPermission(PERMISSIONS.SETTINGS_READ), async (req, res) => {
  const cacheStats = getCacheStats()
  const memUsage = process.memoryUsage()
  const redisHealth = redis.getHealthStatus()
  const redisPing = await redis.ping()

  res.json({
    success: true,
    message: 'Backend is running',
    timestamp: new Date().toISOString(),
    uptime: Math.floor(process.uptime()) + ' seconds',
    database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    redis: {
      status: redisHealth.status,
      isConnected: redisHealth.isConnected,
      ping: redisPing ? 'PONG' : 'FAILED',
      metrics: redisHealth.metrics,
    },
    cache: {
      hits: cacheStats.hits,
      misses: cacheStats.misses,
      keys: cacheStats.keys,
      hitRate: cacheStats.hits > 0
        ? ((cacheStats.hits / (cacheStats.hits + cacheStats.misses)) * 100).toFixed(1) + '%'
        : '0%',
    },
    memory: {
      heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024) + ' MB',
      heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024) + ' MB',
    },
  })
})

// Auth Routes
const authRoutes = require('./routes/auth')
app.use('/api/auth', authRoutes)

// Categories Routes
const categoriesRoutes = require('./routes/categories')
app.use('/api/categories', categoriesRoutes)

// Brands Routes
const brandsRoutes = require('./routes/brands')
app.use('/api/brands', brandsRoutes)

// Bestsellers Routes
const bestsellersRoutes = require('./routes/bestsellers')
app.use('/api', bestsellersRoutes)

// Torob API V3 Routes (server-to-server crawler integration)
const { torobAuth } = require('./middleware/torobAuth')
const torobRoutes = require('./routes/torob')
app.use('/api/torob', torobLimiter, torobAuth, torobRoutes)

// Emalls product feed Routes (GET/POST /api/emalls/list?page=1&item_per_page=50)
const { emallsAuth } = require('./middleware/emallsAuth')
const emallsRoutes = require('./routes/emalls')
app.use('/api/emalls', emallsLimiter, emallsAuth, emallsRoutes)

// Products Routes
// SECURITY: checkProductAccess blocks non-admin access to admin-only filters
const productsRoutes = require('./routes/products')
app.use('/api/products', optional, checkProductAccess, productsRoutes)
// Admin panel create endpoint: /api/v1/admin/products -> same router, guarded identically
app.use('/api/v1/admin/products', productLimiter, optional, checkProductAccess, productsRoutes)

// Search Routes (Trending, Tracking, Suggestions)
const searchRoutes = require('./routes/search')
app.use('/api/search', searchRoutes)

// Orders Routes
const ordersRoutes = require('./routes/orders')
app.use('/api/orders', ordersRoutes)

// Shipping Routes
const shippingRoutes = require('./routes/shipping')
app.use('/api/shipping', shippingRoutes)

// RMA Routes
const rmaRoutes = require('./routes/rma')
app.use('/api/rma', rmaRoutes)

// Cart Routes
const cartRoutes = require('./routes/carts')
app.use('/api/carts', cartRoutes)

// Wishlist Routes
const wishlistRoutes = require('./routes/wishlist')
app.use('/api/wishlist', wishlistRoutes)

// Address Routes
const addressRoutes = require('./routes/addresses')
app.use('/api/addresses', addressRoutes)

// User Routes
const userRoutes = require('./routes/users')
app.use('/api/users', userRoutes)

// Coupon Routes
const couponRoutes = require('./routes/coupons')
app.use('/api/coupons', couponRoutes)

// Tickets Routes
const ticketRoutes = require('./routes/tickets')
app.use('/api/tickets', ticketRoutes)

// Reviews Routes
const reviewRoutes = require('./routes/reviews')
app.use('/api/reviews', reviewRoutes)

// Sales Routes
const saleRoutes = require('./routes/sales')
app.use('/api/sales', saleRoutes)

// Blog & CMS Routes (mount specific /api/blog/categories before /api/blog/:id)
const blogCategoryRoutes = require('./routes/blogCategories')
app.use('/api/blog/categories', blogCategoryRoutes)
const blogRoutes = require('./routes/blog')
app.use('/api/blog', blogRoutes)
const pageRoutes = require('./routes/pages')
app.use('/api/pages', pageRoutes)
const bannerRoutes = require('./routes/banners')
app.use('/api/banners', bannerRoutes)

// Announcements Routes
const announcementRoutes = require('./routes/announcements')
app.use('/api/announcements', announcementRoutes)

// Cache routes
const cacheRoutes = require('./routes/cache')
app.use('/api/cache', cacheRoutes)

// Dashboard Routes
const dashboardRoutes = require('./routes/dashboard')
app.use('/api/dashboard', dashboardRoutes)

// Reports Routes
const reportRoutes = require('./routes/reports')
app.use('/api/reports', reportRoutes)

// Chat AI Routes
const chatRoutes = require('./routes/chatRoutes')
app.use('/api/chat', chatRoutes)

// Notification Routes
const notificationRoutes = require('./routes/notifications')
app.use('/api/notifications', notificationRoutes)

// Admin Management Routes
const adminManagementRoutes = require('./routes/adminManagement')
app.use('/api/admin/management', adminManagementRoutes)

// Admin Setup Routes (One-Time Setup)
const adminSetupRoutes = require('./routes/adminSetup')
app.use('/api/admin/setup', adminSetupRoutes)

// Settings Routes
const settingsRoutes = require('./routes/settings')
app.use('/api/settings', settingsRoutes)

// Backup & Restore Routes (Superadmin only)
const backupRoutes = require('./routes/backup')
app.use('/api/backup', backupRoutes)

// Admin Test Routes (disabled in production unless explicitly enabled via env)
if (process.env.ENABLE_ADMIN_TEST_ROUTES === 'true' || process.env.NODE_ENV === 'development') {
  const adminTestRoutes = require('./routes/admin/test')
  app.use('/api/admin/test', adminTestRoutes)
}

// Audit Logs Routes
const auditLogRoutes = require('./routes/auditLogs')
app.use('/api/audit-logs', auditLogRoutes)

// Uploads Routes (Immediate Image Upload)
const uploadRoutes = require('./routes/uploads')
app.use('/api/uploads', uploadRoutes)

// Newsletter Routes
const newsletterRoutes = require('./routes/newsletter')
app.use('/api/newsletter', newsletterRoutes)

// AI Providers Routes
const aiProviderRoutes = require('./routes/aiProviders')
app.use('/api/ai-providers', aiProviderRoutes)

// Root
app.get('/', (req, res) => {
  res.json({
    message: 'EkgKala Backend API',
    version: '1.0.0',
    endpoints: {
      health: '/api/health',
      categories: '/api/categories',
      products: '/api/products'
    }
  })
})

// ============================================
// SECURITY: Enhanced Error Handling
// ============================================
// 404 Handler - Using secure notFoundHandler
app.use(notFoundHandler)

// Global Error Handler - Prevents information disclosure
// Masks MongoDB errors, hides stack traces in production
app.use(errorHandler)

// ============================================
// Database Connection & Server Start
// ============================================
const PORT = process.env.PORT || 5000

const connectDB = async () => {
  const maxRetries = 3
  let retries = 0

  while (retries < maxRetries) {
    try {
      console.log(`Connecting to MongoDB... (attempt ${retries + 1}/${maxRetries})`)

      const conn = await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ekgkala', {
        serverSelectionTimeoutMS: 30000, // 30 seconds for Atlas
        socketTimeoutMS: 45000,
        maxPoolSize: 10,
        retryWrites: true,
        w: 'majority',
        autoIndex: process.env.NODE_ENV !== 'production',
      })

      console.log(`✅ MongoDB Connected: ${conn.connection.host}`)
      console.log('Database:', mongoose.connection.name)

      // Start Server only after DB connection
      // Initialize Redis (fail-safe, won't block if Redis is down)
      const redisModule = require('./utils/redis')
      redisModule.initRedis().then(() => {
        console.log('🔴 Redis initialization attempted')
      }).catch(() => {
        console.log('⚠️ Redis not available - system will operate without caching')
      })

      // Seed default pages (safe upsert — never overwrites existing data)
      const seedPages = require('./seeders/pageSeeder')
      seedPages()

      const bindHost = process.env.BIND_HOST || (process.env.NODE_ENV === 'production' ? '127.0.0.1' : undefined)
      const onListen = () => {
        console.log(`🚀 Server running on port ${PORT}`)
        console.log(`API: http://localhost:${PORT}/api`)
        console.log(`Uploads: http://localhost:${PORT}/uploads`)
        console.log(`Environment: ${process.env.NODE_ENV || 'development'}`)

        // PM2 readiness signal (works with wait_ready: true in ecosystem.config.js)
        if (process.send) {
          process.send('ready')
          console.log('📡 PM2 ready signal sent')
        }
      }
      const server = bindHost ? app.listen(PORT, bindHost, onListen) : app.listen(PORT, onListen)

      // Standard keep-alive timeouts (long CSV imports set req.setTimeout per-request)
      server.keepAliveTimeout = 65000
      server.headersTimeout = 66000

      // Start Jobs
      const startOrderAutoCompleter = require('./jobs/orderAutoCompleter')
      startOrderAutoCompleter()

      const startCartExpiryWarningJob = require('./jobs/cartExpiryWarningJob')
      startCartExpiryWarningJob()

      const { startCartCleanupJob } = require('./jobs/cartCleanupJob')
      startCartCleanupJob()

      // آزادسازی رزرو موجودی سفارش‌های پرداخت‌نشده‌ی قدیمی (لغو خودکار + بازگشت موجودی)
      const startUnpaidOrderStockReleaseJob = require('./jobs/unpaidOrderStockReleaseJob')
      startUnpaidOrderStockReleaseJob()

      // غیرفعال‌سازی خودکار پیشنهاد لحظه‌ای/شگفت‌انگیزِ منقضی + حذف تخفیف (هر دقیقه)
      const { startPromotionExpiryJob } = require('./jobs/promotionExpiryJob')
      startPromotionExpiryJob()

      // زمان‌بندی بکاپ‌گیری خودکار (بر اساس تنظیمات ذخیره شده در Settings)
      const { startBackupScheduler } = require('./jobs/backupSchedulerJob')
      Promise.resolve(startBackupScheduler()).catch((err) => {
        console.error('[BackupScheduler] Startup failed:', err.message)
      })

      // Bestsellers Score Recalculation (every 30 minutes)
      const { recalculateAllScores } = require('./services/bestsellersScoreEngine')
      const BESTSELLERS_RECALC_INTERVAL = 30 * 60 * 1000 // 30 minutes

      // Initial calculation after 60s delay (let server stabilize)
      setTimeout(() => {
        recalculateAllScores()
          .then((count) => console.log(`[BestSellers] ✅ Initial score calculation: ${count} products`))
          .catch((err) => console.error('[BestSellers] ❌ Initial calculation failed:', err.message))
      }, 60000)

      // Periodic recalculation
      setInterval(() => {
        recalculateAllScores()
          .then((count) => console.log(`[BestSellers] ✅ Periodic score update: ${count} products`))
          .catch((err) => console.error('[BestSellers] ❌ Periodic calculation failed:', err.message))
      }, BESTSELLERS_RECALC_INTERVAL)

      return // Success - exit function

    } catch (err) {
      retries++
      console.error(`❌ MongoDB connection attempt ${retries} failed:`, err.message)

      if (retries < maxRetries) {
        console.log(`⏳ Retrying in 5 seconds...`)
        await new Promise(resolve => setTimeout(resolve, 5000))
      } else {
        console.error('❌ All MongoDB connection attempts failed. Exiting...')
        process.exit(1)
      }
    }
  }
}

// Connection Events
mongoose.connection.on('disconnected', () => {
  console.log('MongoDB disconnected')
})

mongoose.connection.on('error', (err) => {
  console.error('MongoDB connection error:', err)
})

// Initialize
connectDB()

// Graceful Shutdown
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, closing server gracefully...')

  // Disconnect Redis first
  try {
    const redisModule = require('./utils/redis')
    await redisModule.disconnect()
    console.log('Redis connection closed')
  } catch (e) {
    // Ignore Redis disconnect errors
  }

  // Then close MongoDB. Mongoose 7 returns a promise and does not accept a callback.
  try {
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.close()
      console.log('MongoDB connection closed')
    } else if (mongoose.connection.readyState === 2) {
      // A failed/unreachable initial connection can otherwise keep shutdown waiting.
      void mongoose.connection.close(true).catch((error) => {
        console.error('MongoDB connection close failed:', error.message)
      })
      console.log('MongoDB connection was still opening; forced close initiated')
    } else {
      console.log('MongoDB connection was already closed')
    }
  } catch (error) {
    console.error('MongoDB connection close failed:', error.message)
  }

  process.exit(0)
})
