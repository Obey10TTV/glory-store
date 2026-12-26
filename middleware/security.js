const rateLimit = require('express-rate-limit')
const { ipKeyGenerator } = require('express-rate-limit')
const hpp = require('hpp')
const xss = require('xss')
const crypto = require('crypto')
const { body, validationResult } = require('express-validator')
const { BEAUTY_CATEGORIES, JEWELLERY_MATERIALS, isCosmeticsCategory, isValidProductType } = require('../utils/catalogTaxonomy')
const { isStockProductImage } = require('../utils/productImageProcessing')

const isUnitedKingdom = (country = '') => (
  ['united kingdom', 'uk', 'great britain', 'gb'].includes(String(country).trim().toLowerCase())
)

const normalizePhone = (value = '') => {
  const compact = String(value).trim().replace(/[\s().-]/g, '')
  return compact.startsWith('0044') ? `+44${compact.slice(4)}` : compact
}

const isValidInternationalPhone = (value) => {
  const phone = normalizePhone(value)
  return /^\+?\d{7,15}$/.test(phone) && !/^\+?0+$/.test(phone)
}

const isValidUkPhone = (value) => /^(?:\+44|0)[1-9]\d{8,10}$/.test(normalizePhone(value))

const isValidUkPostcode = (value) => (
  /^(?:GIR\s?0AA|[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2})$/i.test(String(value).trim())
)

// ── 1. ENHANCED RATE LIMITERS ──

// General API limiter
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100,
  message: { message: 'Too many requests from this IP, please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.ip === '127.0.0.1' // skip localhost
})

// Strict auth limiter
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { message: 'Too many login attempts, please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
})

// A per-account limit remains effective when an attacker rotates IP addresses.
// The HMAC key avoids retaining raw email addresses in the limiter store.
const accountRateLimitKey = (req) => {
  const email = String(req.body?.email || '').trim().toLowerCase()
  const key = process.env.RATE_LIMIT_KEY_SECRET || process.env.JWT_SECRET || 'glory-local-rate-limit'
  const digest = crypto.createHmac('sha256', key)
    .update(email || ipKeyGenerator(req.ip || 'unknown'))
    .digest('hex')
  return `account:${digest}`
}

const authAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  keyGenerator: accountRateLimitKey,
  message: { message: 'Too many attempts for this account. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false
})

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 8,
  message: { message: 'Too many verification attempts, please try again after 10 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
})

const otpAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: accountRateLimitKey,
  message: { message: 'Too many verification attempts for this account. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false
})

// Upload limiter
const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 20,
  message: { message: 'Too many uploads, please try again after an hour.' }
})

// Payment limiter
const paymentLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: { message: 'Too many payment attempts, please try again later.' }
})

const positiveIntegerFromEnv = (name, fallback, maximum) => {
  const parsed = Number.parseInt(process.env[name], 10)
  if (!Number.isInteger(parsed) || parsed < 1) return fallback
  return Math.min(parsed, maximum)
}

// Skin Guide has a deliberately small burst allowance. The database-backed
// daily allowance in skinGuideQuotaService remains effective across restarts.
const skinGuideLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: () => positiveIntegerFromEnv('SKIN_GUIDE_HOURLY_REQUEST_LIMIT', 12, 60),
  keyGenerator: (req) => {
    const subject = req.user?._id
      ? `user:${req.user._id}`
      : `ip:${ipKeyGenerator(req.ip || 'unknown')}`
    const key = process.env.RATE_LIMIT_KEY_SECRET || process.env.JWT_SECRET || 'glory-local-rate-limit'
    return `skin-guide:${crypto.createHmac('sha256', key).update(subject).digest('hex')}`
  },
  message: { message: 'Skin Guide is taking a short break. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false
})

// Reports are intentionally rate-limited to reduce abuse of the moderation queue.
const reportLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 10,
  message: { message: 'Too many reports, please try again tomorrow.' },
  standardHeaders: true,
  legacyHeaders: false
})

const moderationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  message: { message: 'Too many moderation actions, please try again shortly.' },
  standardHeaders: true,
  legacyHeaders: false
})

// ── 2. XSS PROTECTION ──
const sanitizeValue = (value) => {
  if (typeof value === 'string') {
    return xss(value)
  }

  if (Array.isArray(value)) {
    return value.map(sanitizeValue)
  }

  if (value && typeof value === 'object') {
    Object.keys(value).forEach((key) => {
      value[key] = sanitizeValue(value[key])
    })
  }

  return value
}

const sanitizeInput = (req, res, next) => {
  if (req.body) {
    req.body = sanitizeValue(req.body)
  }
  if (req.query) {
    req.query = sanitizeValue(req.query)
  }
  if (req.params) {
    req.params = sanitizeValue(req.params)
  }
  next()
}

// ── 3. SUSPICIOUS IP DETECTION ──
const blockedIPs = new Map()
const requestCounts = new Map()

const ipProtection = (req, res, next) => {
  const ip = req.ip || req.connection.remoteAddress

  const blockedUntil = blockedIPs.get(ip)
  if (blockedUntil && blockedUntil > Date.now()) {
    return res.status(429).json({ message: 'Unusual activity detected. Please try again later.' })
  }
  if (blockedUntil) {
    blockedIPs.delete(ip)
  }

  // Track request patterns
  const now = Date.now()
  const windowMs = 60 * 1000 // 1 minute
  
  // Keep local protective state bounded. Production must use a shared limiter store.
  if (requestCounts.size > 10000 && !requestCounts.has(ip)) {
    const oldest = requestCounts.keys().next().value
    requestCounts.delete(oldest)
  }

  if (!requestCounts.has(ip)) {
    requestCounts.set(ip, [])
  }
  
  const requests = requestCounts.get(ip).filter(time => now - time < windowMs)
  requests.push(now)
  requestCounts.set(ip, requests)

  // Flag IP if more than 200 requests per minute
  if (requests.length > 200) {
    blockedIPs.set(ip, now + (15 * 60 * 1000))
    requestCounts.delete(ip)
    console.warn(`Suspicious IP temporarily blocked: ${ip}`)
    return res.status(429).json({ message: 'Unusual activity detected. Access temporarily blocked.' })
  }

  next()
}

// ── 4. INPUT VALIDATION RULES ──
const strongPassword = () => body('password')
  .isString().withMessage('Enter a password').bail()
  .isLength({ min: 10, max: 128 })
  .withMessage('Password must be between 10 and 128 characters')
  .matches(/[a-z]/)
  .withMessage('Password must contain a lowercase letter')
  .matches(/[A-Z]/)
  .withMessage('Password must contain an uppercase letter')
  .matches(/\d/)
  .withMessage('Password must contain at least one number')
  .matches(/[^A-Za-z0-9]/)
  .withMessage('Password must contain a special character')

const validatePasswordReset = [
  body('token').isString().bail().matches(/^[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/)
    .withMessage('This reset link is invalid. Request a new link.'),
  strongPassword().bail().custom(value => Buffer.byteLength(value, 'utf8') <= 72)
    .withMessage('Use a password that takes up 72 bytes or fewer')
]

const validateRegister = [
  body('name')
    .trim()
    .isLength({ min: 2, max: 50 })
    .withMessage('Name must be between 2 and 50 characters')
    .matches(/^[\p{L}\p{M} .’'-]+$/u)
    .withMessage('Use letters, spaces, apostrophes, hyphens or full stops in your name'),
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email'),
  strongPassword(),
  body('isSeller')
    .optional()
    .isBoolean()
    .toBoolean()
    .withMessage('Seller selection must be true or false'),
  body('brandName')
    .custom((value, { req }) => {
      if (!req.body.isSeller) return true
      const brandName = String(value || '').trim()
      if (brandName.length < 2 || brandName.length > 80) {
        throw new Error('Seller brand name must be between 2 and 80 characters')
      }
      return true
    }),
  body('marketCode')
    .optional()
    .isIn(['GB', 'US', 'CA', 'NG'])
    .withMessage('Choose an available Glory market'),
  body('startDate')
    .optional({ checkFalsy: true })
    .matches(/^\d{4}-\d{2}-\d{2}$/)
    .withMessage('Choose a valid campaign start date'),
]

const validateUpdateProfile = [
  body('currentPassword')
    .if(body('password').notEmpty())
    .isString()
    .bail()
    .isLength({ min: 1, max: 128 })
    .withMessage('Enter your current password to change it'),
  body('name')
    .optional()
    .trim()
    .isLength({ min: 2, max: 50 })
    .withMessage('Name must be between 2 and 50 characters')
    .matches(/^[\p{L}\p{M} .’'-]+$/u)
    .withMessage('Use letters, spaces, apostrophes, hyphens or full stops in your name'),
  strongPassword().optional({ checkFalsy: true }),
]

const validateLogin = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email'),
  body('password')
    .notEmpty()
    .withMessage('Password is required'),
]

const validateGoogleAuth = [
  body('credential')
    .isString()
    .isLength({ min: 100, max: 8192 })
    .withMessage('Google credential is invalid'),
  body('isSeller')
    .optional()
    .isBoolean()
    .toBoolean()
    .withMessage('Seller selection must be true or false'),
  body('brandName')
    .custom((value, { req }) => {
      if (!req.body.isSeller) return true
      const brandName = String(value || '').trim()
      if (brandName.length < 2 || brandName.length > 80) {
        throw new Error('Seller brand name must be between 2 and 80 characters')
      }
      return true
    }),
  body('marketCode')
    .optional()
    .isIn(['GB', 'US', 'CA', 'NG'])
    .withMessage('Choose an available Glory market'),
]

const validateGoogleLink = [
  ...validateGoogleAuth,
  body('password')
    .isString()
    .isLength({ min: 1, max: 128 })
    .withMessage('Current password is required'),
]

const validateEmailOtp = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email'),
  body('otp')
    .trim()
    .matches(/^\d{6}$/)
    .withMessage('Verification code must be 6 digits'),
]

const validateEmailOnly = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email'),
]

const validateOtpOnly = [
  body('otp')
    .trim()
    .matches(/^\d{6}$/)
    .withMessage('Verification code must be 6 digits'),
]

const validateSecondFactor = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email'),
  body('otp')
    .trim()
    .custom((value) => /^\d{6}$/.test(value) || /^[A-F0-9]{6}-[A-F0-9]{6}$/i.test(value))
    .withMessage('Enter a 6-digit code or a valid recovery code'),
]

const validateProduct = [
  body('name')
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Product name must be between 2 and 100 characters'),
  body('price')
    .isNumeric()
    .isFloat({ min: 0.01 })
    .withMessage('Price must be a positive number'),
  body('compareAtPrice')
    .optional({ checkFalsy: true })
    .isFloat({ min: 0.01 })
    .withMessage('Compare-at price must be a positive number')
    .custom((value, { req }) => Number(value) > Number(req.body.price))
    .withMessage('Compare-at price must be higher than the selling price'),
  body('sku')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 64 })
    .withMessage('SKU must be 64 characters or less'),
  body('size')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 80 })
    .withMessage('Size must be 80 characters or less'),
  body('productType')
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Product type must be between 2 and 100 characters')
    .custom((value, { req }) => isValidProductType(req.body.category, value))
    .withMessage('Choose a product type that belongs to the selected category'),
  body('jewelleryMaterials')
    .custom((value, { req }) => {
      if (req.body.category !== 'Jewellery') return value === undefined
      return Array.isArray(value) && value.length > 0 && value.length <= JEWELLERY_MATERIALS.length
        && new Set(value).size === value.length && value.every(material => JEWELLERY_MATERIALS.includes(material))
    })
    .withMessage('Choose valid materials for this jewellery listing'),
  body('countryOfOrigin')
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Country of origin must be between 2 and 100 characters'),
  body('barcode')
    .optional({ checkFalsy: true })
    .trim()
    .matches(/^[A-Za-z0-9-]{4,64}$/)
    .withMessage('Barcode must contain 4 to 64 letters, numbers, or dashes'),
  body('brand')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 2, max: 80 })
    .withMessage('Brand must be between 2 and 80 characters'),
  body('image')
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .withMessage('Product image must be a valid URL')
    .custom(url => !isStockProductImage(url))
    .withMessage('Upload a photograph of the exact product instead of a stock photo.'),
  body('imageProcessing.presentationBackground')
    .optional()
    .isIn(['white', 'black', 'berry'])
    .withMessage('Choose a valid Glory product background'),
  body('imageProcessing.useProcessedImage')
    .optional()
    .isBoolean()
    .withMessage('Product image preference must be valid'),
  body('imageProcessing.sourcePublicId')
    .optional()
    .isString()
    .isLength({ max: 300 })
    .withMessage('Product image source reference is invalid'),
  body('imageProcessing.cutoutPublicId')
    .optional()
    .isString()
    .isLength({ max: 300 })
    .withMessage('Product cutout reference is invalid'),
  body('images')
    .isArray({ min: 2, max: 6 })
    .withMessage('Add at least two gallery photos and no more than six, alongside your main photo.')
    .bail()
    .custom((photos, { req }) => {
      const urls = [req.body.image, ...photos]
        .filter(url => typeof url === 'string' && url.trim())
        .map(url => url.trim().split('#', 1)[0])
      return new Set(urls).size >= 3
    })
    .withMessage('Upload at least three different photos of the same product, including the main photo.'),
  body('images.*')
    .optional()
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .withMessage('Every gallery image must be a valid URL')
    .custom(url => !isStockProductImage(url))
    .withMessage('Use photographs of the exact product in the gallery.'),
  body('galleryImageProcessing')
    .optional()
    .isArray({ max: 6 })
    .withMessage('Product gallery image processing is invalid.'),
  body('variants')
    .optional()
    .isArray({ max: 30 })
    .withMessage('A product can have up to 30 variants'),
  body('variants.*.name')
    .optional()
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Variant names must be 100 characters or less'),
  body('variants.*.sku')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 64 })
    .withMessage('Variant SKUs must be 64 characters or less'),
  body('variants.*.price')
    .optional({ checkFalsy: true })
    .isFloat({ min: 0.01 })
    .withMessage('Variant prices must be positive'),
  body('variants.*.countInStock')
    .optional()
    .isInt({ min: 0 })
    .withMessage('Variant stock must be a non-negative integer'),
  body('variants.*.image')
    .optional({ checkFalsy: true })
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .withMessage('Variant images must be valid URLs')
    .custom(url => !isStockProductImage(url))
    .withMessage('Use photographs of the exact shade, size or variant.'),
  body('description')
    .trim()
    .isLength({ min: 40, max: 2000 })
    .withMessage('Description must be between 40 and 2000 characters'),
  body('ingredients')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 2000 })
    .withMessage('Ingredients must be 2000 characters or less'),
  body('howToUse')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 1200 })
    .withMessage('How to use must be 1200 characters or less'),
  body('keyBenefits')
    .isArray({ min: 2, max: 8 })
    .withMessage('Add between 2 and 8 key benefits'),
  body('keyBenefits.*')
    .optional()
    .trim()
    .isLength({ min: 2, max: 120 })
    .withMessage('Each benefit must be between 2 and 120 characters'),
  body('category')
    .isIn(BEAUTY_CATEGORIES)
    .withMessage('Invalid category'),
  body('countInStock')
    .isInt({ min: 0 })
    .withMessage('Stock must be a non-negative integer'),
  body('lowStockThreshold')
    .optional()
    .isInt({ min: 0, max: 1000 })
    .withMessage('Low-stock threshold must be between 0 and 1000'),
  body('marketCode')
    .optional()
    .isIn(['GB', 'US', 'CA', 'NG'])
    .withMessage('Choose an available Glory market'),
  body('acceptedPaymentMethods')
    .optional()
    .isArray({ min: 1, max: 5 })
    .withMessage('Choose at least one supported seller payment method'),
  body('acceptedPaymentMethods.*')
    .optional()
    .isIn(['card', 'bank_transfer', 'ussd', 'cash_on_delivery'])
    .withMessage('Unsupported seller payment method'),
  body('listingEvidence')
    .isObject()
    .withMessage('Listing evidence is required before review'),
  body('listingEvidence.condition')
    .isIn(['new_sealed', 'new_unsealed', 'sample'])
    .withMessage('Choose a valid product condition'),
  body('listingEvidence.batchCode')
    .trim()
    .matches(/^[A-Za-z0-9/ -]{2,80}$/)
    .withMessage('Enter the batch, lot or item reference'),
  body('listingEvidence.expiryOrPao')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 2, max: 80 })
    .withMessage('Expiry or period-after-opening information must be between 2 and 80 characters'),
  body('listingEvidence.supplierInvoiceAvailable')
    .custom(value => value === true || value === 'true')
    .withMessage('Confirm that you can provide a supplier invoice or proof of source if Glory asks'),
  body('listingEvidence.supplierInvoiceReference')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 160 })
    .withMessage('Supplier invoice reference must be 160 characters or less'),
  body('listingEvidence.safetyDocumentationAvailable')
    .custom((value, { req }) => (
      !isCosmeticsCategory(req.body.category, req.body.productType) || value === true || value === 'true'
    ))
    .withMessage('Confirm that safety or compliance information can be provided if Glory asks'),
  body('listingEvidence.responsiblePersonName')
    .trim()
    .isLength({ min: 2, max: 160 })
    .withMessage('Enter the Responsible Person or brand named on the packaging'),
  body('listingEvidence.packagingPhotosConfirmed')
    .custom(value => value === true || value === 'true')
    .withMessage('Confirm that your product photos show the packaging and label'),
  body('listingEvidence.declarationAccepted')
    .custom(value => value === true || value === 'true')
    .withMessage('Confirm that your listing is accurate and compliant'),
]

const validateConversationStart = [
  body('listingId')
    .isMongoId()
    .withMessage('Choose a valid listing'),
  body('message')
    .trim()
    .isLength({ min: 10, max: 1200 })
    .withMessage('Messages must be between 10 and 1200 characters'),
]

const validateConversationMessage = [
  body('message')
    .trim()
    .isLength({ min: 1, max: 1200 })
    .withMessage('Messages must be between 1 and 1200 characters'),
]

const validateListingReport = [
  body('reason')
    .isIn(['counterfeit', 'unsafe_product', 'misleading_listing', 'suspected_scam', 'prohibited_item', 'stolen_content', 'other'])
    .withMessage('Choose a valid report reason'),
  body('detail')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 10, max: 1200 })
    .withMessage('Report details must be between 10 and 1200 characters'),
  body('detail').custom((value, { req }) => (
    req.body.reason !== 'other' || String(value || '').trim().length >= 10
  )).withMessage('Please add enough detail for an "Other" report'),
]

const validateReportReview = [
  body('status')
    .isIn(['received', 'in_review', 'actioned', 'dismissed'])
    .withMessage('Choose a valid report status'),
  body('adminNote')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 1200 })
    .withMessage('Admin notes must be 1200 characters or less'),
  body('listingAction')
    .optional({ checkFalsy: true })
    .isIn(['none', 'pause', 'remove'])
    .withMessage('Choose a valid listing action'),
]

const validatePromotionCheckout = [
  body('listingId')
    .isMongoId()
    .withMessage('Choose a valid approved listing'),
  body('promotionId')
    .optional({ checkFalsy: true })
    .isMongoId()
    .withMessage('Choose a valid approved campaign'),
  body('planCode')
    .trim()
    .matches(/^[a-z0-9_]{3,60}$/)
    .withMessage('Choose a valid promotion plan'),
  body('marketCode')
    .optional()
    .isIn(['GB', 'US', 'CA', 'NG'])
    .withMessage('Choose an available Glory market'),
  body('creativeHeadline')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 4, max: 100 })
    .withMessage('Video campaign headline must be between 4 and 100 characters'),
  body('creativeCopy')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 12, max: 220 })
    .withMessage('Video campaign copy must be between 12 and 220 characters'),
  body('creativeMediaUrl')
    .optional({ checkFalsy: true })
    .isURL({ protocols: ['https'], require_protocol: true })
    .withMessage('Upload a secure campaign creative first'),
  body('creativeMediaType')
    .optional({ checkFalsy: true })
    .isIn(['image', 'video'])
    .withMessage('Choose a valid campaign creative type'),
  body('creativeSafetyDeclaration')
    .optional()
    .isBoolean()
    .withMessage('Confirm the campaign safety declaration'),
  body('creativeCtaLabel')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 2, max: 40 })
    .withMessage('Campaign button label must be between 2 and 40 characters'),
]

const validateOrder = [
  body('orderItems')
    .isArray({ min: 1 })
    .withMessage('Order must have at least one item'),
  body('orderItems.*.product')
    .isMongoId()
    .withMessage('Each order item must reference a valid product'),
  body('orderItems.*.variantId')
    .optional({ checkFalsy: true })
    .isMongoId()
    .withMessage('Each selected variant must be valid'),
  body('orderItems.*.quantity')
    .isInt({ min: 1 })
    .withMessage('Each order item must have a valid quantity'),
  body('shippingAddress.fullName')
    .trim()
    .notEmpty()
    .withMessage('Full name is required'),
  body('shippingAddress.address')
    .trim()
    .notEmpty()
    .withMessage('Street address is required'),
  body('shippingAddress.city')
    .trim()
    .notEmpty()
    .withMessage('City is required'),
  body('shippingAddress.state')
    .trim()
    .notEmpty()
    .withMessage('County, state or region is required'),
  body('shippingAddress.country')
    .trim()
    .isLength({ min: 2, max: 80 })
    .withMessage('Destination country is required'),
  body('shippingAddress.postalCode')
    .trim()
    .custom((value, { req }) => {
      const country = req.body?.shippingAddress?.country
      if (isUnitedKingdom(country)) return isValidUkPostcode(value)
      return String(value).trim().length >= 2 && String(value).trim().length <= 16
    })
    .withMessage('Please provide a valid postcode or ZIP code'),
  body('shippingAddress.phone')
    .custom((value, { req }) => {
      const country = req.body?.shippingAddress?.country
      return isUnitedKingdom(country) ? isValidUkPhone(value) : isValidInternationalPhone(value)
    })
    .withMessage('Please provide a valid phone number'),
  body('paymentMethod')
    .isIn(['Stripe', 'PayOnDelivery', 'Paystack'])
    .withMessage('Invalid payment method'),
]

const validateSellerProfile = [
  body('brandName')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 2, max: 80 })
    .withMessage('Brand name must be between 2 and 80 characters'),
  body('storeName')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ min: 2, max: 80 })
    .withMessage('Store name must be between 2 and 80 characters'),
  ...['storefrontLayouts', 'storefrontMotion'].map(field => body(field).optional().custom(value =>
    value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, option]) =>
      (['hero', 'story', 'picks', 'products'].includes(key) || BEAUTY_CATEGORIES.includes(key))
      && (field === 'storefrontLayouts' ? ['classic', 'editorial', 'bold'] : ['none', 'fade', 'rise']).includes(option)))
    .withMessage('Choose a supported design for each storefront section.')),
  body('storefrontCategories').optional().custom(value => Array.isArray(value)
    && value.length <= BEAUTY_CATEGORIES.length && new Set(value).size === value.length
    && value.every(category => BEAUTY_CATEGORIES.includes(category)))
    .withMessage('Choose distinct catalogue categories.'),
  body('storefrontSections').optional().custom(value => Array.isArray(value)
    && value.length === 3 && ['story', 'picks', 'products'].every(section => value.includes(section)))
    .withMessage('Choose each section once.'),
  body('storefrontPicks').optional().custom(value => Array.isArray(value) && value.length <= 4
    && new Set(value).size === value.length && value.every(id => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)))
    .withMessage('Choose up to four different products.'),
  body('storefrontStory').optional().isString().bail().trim().isLength({ max: 350 })
    .custom(value => !/(?:https?:|www\.|@|\b[\w-]+\.[a-z]{2,}\b|\d(?:[\s().+-]*\d){6})/i.test(value))
    .withMessage('Use up to 350 characters without links or contact details.'),
  body('storefrontPublished')
    .optional()
    .custom(value => typeof value === 'boolean')
    .withMessage('Choose whether to publish the storefront'),
  body('storefrontTheme')
    .optional()
    .isIn(['rose', 'ivory', 'plum', 'gold', 'black', 'white', 'cream', 'sage'])
    .withMessage('Choose an available storefront theme'),
  body('bio')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 600 })
    .withMessage('Store bio must be 600 characters or less'),
  body('businessEmail')
    .optional({ checkFalsy: true })
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid business email'),
  body('phone')
    .optional({ checkFalsy: true })
    .custom(isValidInternationalPhone)
    .withMessage('Please provide a valid phone number'),
  body('city')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 80 })
    .withMessage('City must be 80 characters or less'),
  body('province')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 80 })
    .withMessage('County or region must be 80 characters or less'),
  body('country')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 80 })
    .withMessage('Country must be 80 characters or less'),
  body('website')
    .optional({ checkFalsy: true })
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .withMessage('Website must be a valid URL starting with http:// or https://'),
  body('instagram')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 80 })
    .withMessage('Instagram handle must be 80 characters or less'),
  body('businessType')
    .optional()
    .isIn(['registered_business', 'sole_trader', 'independent_seller'])
    .withMessage('Choose a valid business type'),
  body('taxStatus')
    .optional()
    .isIn(['not_registered', 'registered', 'not_applicable'])
    .withMessage('Choose a valid tax status'),
  body('returnPolicy')
    .optional()
    .isIn(['not_specified', 'returns_accepted', 'final_sale', 'contact_seller'])
    .withMessage('Choose a valid return policy'),
  body('returnPolicyDetail')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 500 })
    .withMessage('Return policy details must be 500 characters or less'),
  body('responseTimeCommitment')
    .optional()
    .isIn(['not_specified', 'within_24_hours', 'within_48_hours', 'within_3_days'])
    .withMessage('Choose a valid response time commitment'),
  body('acceptedPaymentMethods')
    .optional()
    .isArray({ min: 1, max: 5 })
    .withMessage('Choose at least one supported payment method'),
  body('acceptedPaymentMethods.*')
    .optional()
    .isIn(['card', 'bank_transfer', 'ussd', 'cash_on_delivery'])
    .withMessage('Unsupported payment method'),
  body('marketCode')
    .optional()
    .isIn(['GB', 'US', 'CA', 'NG'])
    .withMessage('Choose an available Glory market'),
  body('submitForReview')
    .optional()
    .isBoolean()
    .withMessage('submitForReview must be true or false')
]

// ── 5. VALIDATION ERROR HANDLER ──
const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req)
  if (!errors.isEmpty()) {
    return res.status(400).json({
      message: 'Validation failed',
      errors: errors.array().map(err => ({
        field: err.path,
        message: err.msg
      }))
    })
  }
  next()
}

// ── 6. SECURITY HEADERS ──
const securityHeaders = (req, res, next) => {
  // Prevent clickjacking
  res.setHeader('X-Frame-Options', 'DENY')
  // Prevent MIME sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff')
  // Disable legacy browser XSS filters that can introduce edge-case issues.
  res.setHeader('X-XSS-Protection', '0')
  // Referrer policy
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
  // Permissions policy
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()')
  // Isolate browsing contexts for modern browsers.
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  next()
}

// ── 7. HPP PROTECTION ──
const hppProtection = hpp({
  whitelist: ['price', 'rating', 'category', 'brand', 'productType']
})

module.exports = {
  generalLimiter,
  authLimiter,
  authAccountLimiter,
  otpLimiter,
  otpAccountLimiter,
  uploadLimiter,
  paymentLimiter,
  skinGuideLimiter,
  reportLimiter,
  moderationLimiter,
  sanitizeInput,
  ipProtection,
  validateRegister,
  validateUpdateProfile,
  validateLogin,
  validatePasswordReset,
  validateGoogleAuth,
  validateGoogleLink,
  validateEmailOtp,
  validateEmailOnly,
  validateOtpOnly,
  validateSecondFactor,
  validateProduct,
  validateConversationStart,
  validateConversationMessage,
  validateListingReport,
  validateReportReview,
  validatePromotionCheckout,
  validateSellerProfile,
  validateOrder,
  isUnitedKingdom,
  isValidInternationalPhone,
  isValidUkPhone,
  isValidUkPostcode,
  handleValidationErrors,
  securityHeaders,
  hppProtection
}
