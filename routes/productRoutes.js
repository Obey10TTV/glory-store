const express = require('express')
const { getOpenMarketCodes } = require('../services/regionalOperations')

const router = express.Router()
const Product = require('../models/product')
const { protect, seller, verifiedSeller, hasAdminAccess } = require('../middleware/auth')
const {
  validateProduct,
  handleValidationErrors
} = require('../middleware/security')
const { BEAUTY_CATEGORIES, CATEGORY_PRODUCT_TYPES, canonicalizeProductType, getJewelleryMaterialFilter } = require('../utils/catalogTaxonomy')
const {
  MARKET_CODES,
  getEffectiveSellerPlan,
  getMarketplaceConfig,
  normalizeMarketCode,
  nigeriaCatalogueFilter,
  normalizePaymentMethods
} = require('../services/marketplaceService')
const { enforceSellerPlanVisibility } = require('../services/sellerPlanEnforcementService')
const { prepareProductImageProcessing, prepareGalleryImageProcessing, withoutStockProductImages } = require('../utils/productImageProcessing')
const cloudinary = require('cloudinary').v2

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
})

const publicSellerFields = [
  'name',
  'sellerProfile.storeName',
  'sellerProfile.storefrontPublished',
  'sellerProfile.storefrontMarket',
  'sellerProfile.storefrontExpiresAt',
  'sellerProfile.brandName',
  'sellerProfile.marketCode',
  'sellerProfile.verificationStatus',
  'sellerProfile.returnPolicy'
].join(' ')

const escapeSearchTerm = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const catalogueSearchFields = ['name', 'brand', 'category', 'productType', 'description', 'jewelleryMaterials']
const searchCategoryAliases = new Map([
  ['perfume', 'Fragrance'],
  ['perfumes', 'Fragrance'],
  ['jewelry', 'Jewellery']
])
const matchSearchWords = (term, fields) => ({
  $and: term.replace(/\b(skin|hair)[\s-]+care\b/gi, '$1care').split(/\s+/).map(word => {
    const normalized = word.toLowerCase()
    const pattern = /^(skin|hair)care$/.test(normalized)
      ? normalized.replace('care', '[\\s-]*care')
      : escapeSearchTerm(word)
    const match = new RegExp(pattern, 'i')
    const alternatives = fields.map(field => ({ [field]: match }))
    const category = searchCategoryAliases.get(normalized)
    if (category) alternatives.push({ category })
    return { $or: alternatives }
  })
})

const canManageProduct = (product, req) => {
  const { user } = req
  const sellerId = product.seller?._id || product.seller
  return hasAdminAccess(req) || sellerId?.toString() === user._id.toString()
}

const getSellerListingBrand = (req, requestedBrand = '') => {
  const { user } = req
  if (hasAdminAccess(req)) return String(requestedBrand || '').trim()
  return String(user.sellerProfile?.brandName || user.sellerProfile?.storeName || '').trim()
}

const prepareListingEvidence = (evidence = {}, { reviewed = false } = {}) => ({
  status: reviewed ? 'reviewed' : 'submitted',
  condition: evidence.condition,
  packagingPhotosConfirmed: evidence.packagingPhotosConfirmed === true || evidence.packagingPhotosConfirmed === 'true',
  batchCode: String(evidence.batchCode || '').trim(),
  expiryOrPao: String(evidence.expiryOrPao || '').trim(),
  supplierInvoiceAvailable: evidence.supplierInvoiceAvailable === true || evidence.supplierInvoiceAvailable === 'true',
  supplierInvoiceReference: String(evidence.supplierInvoiceReference || '').trim(),
  safetyDocumentationAvailable: evidence.safetyDocumentationAvailable === true || evidence.safetyDocumentationAvailable === 'true',
  responsiblePersonName: String(evidence.responsiblePersonName || '').trim(),
  declarationAccepted: evidence.declarationAccepted === true || evidence.declarationAccepted === 'true',
  submittedAt: new Date(),
  reviewedAt: reviewed ? new Date() : undefined
})

// GET ALL PRODUCTS - Public
router.get('/', async (req, res) => {
  try {
    const hasCatalogueQuery = Object.keys(req.query).length > 0
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1)
    const limit = Math.min(48, Math.max(1, Number.parseInt(req.query.limit, 10) || 24))
    const category = String(req.query.category || '').slice(0, 80)
    const catalogueCategories = category
      ? [category].filter(value => Object.hasOwn(CATEGORY_PRODUCT_TYPES, value))
      : BEAUTY_CATEGORIES
    const query = {
      approvalStatus: 'approved',
      planVisibilityStatus: { $ne: 'paused' },
      category: { $in: catalogueCategories }
    }
    const q = String(req.query.q || '').trim().slice(0, 100)
    if (req.query.market === 'all' && q) query.marketCode = { $in: MARKET_CODES }
    else if (req.query.market) query.marketCode = normalizeMarketCode(req.query.market, 'GB')
    else query.marketCode = { $ne: 'NG' }
    Object.assign(query, nigeriaCatalogueFilter(query.marketCode))
    if (q) Object.assign(query, matchSearchWords(q, catalogueSearchFields))
    if (req.query.productType) {
      const productType = canonicalizeProductType(category, req.query.productType)
      if (!productType) {
        return res.status(400).json({ message: 'Choose a product type that belongs to the selected category' })
      }
      query.productType = productType
    }
    if (req.query.material !== undefined) {
      const materials = getJewelleryMaterialFilter(req.query.material)
      if (category !== 'Jewellery' || !materials.length) {
        return res.status(400).json({ message: 'Choose a supported jewellery material.' })
      }
      query.jewelleryMaterials = { $in: materials }
    }
    if (req.query.brand) query.brand = String(req.query.brand).slice(0, 80)
    if (req.query.minPrice || req.query.maxPrice) {
      query.price = {}
      if (req.query.minPrice) query.price.$gte = Math.max(0, Number(req.query.minPrice) || 0)
      if (req.query.maxPrice) query.price.$lte = Math.max(0, Number(req.query.maxPrice) || 0)
    }
    const sortOptions = {
      newest: { createdAt: -1 },
      price_asc: { price: 1, createdAt: -1 },
      price_desc: { price: -1, createdAt: -1 },
      rating: { rating: -1, numReviews: -1 }
    }
    const sort = sortOptions[req.query.sort] || sortOptions.newest

    const productQuery = Product.find(query)
      .populate('seller', publicSellerFields)
      .sort(sort)

    if (!hasCatalogueQuery) {
      // Preserve the legacy array response while preventing unbounded public
      // catalogue reads. Filtered catalogue requests retain pagination below.
      return res.json((await productQuery.limit(48)).map(withoutStockProductImages))
    }

    const facetQuery = { ...query }
    delete facetQuery.brand
    delete facetQuery.productType
    const [products, total, categories, brands, productTypes] = await Promise.all([
      productQuery.skip((page - 1) * limit).limit(limit),
      Product.countDocuments(query),
      Product.distinct('category', {
        approvalStatus: 'approved',
        planVisibilityStatus: { $ne: 'paused' },
        category: { $in: BEAUTY_CATEGORIES },
        marketCode: query.marketCode,
        ...nigeriaCatalogueFilter(query.marketCode)
      }),
      Product.distinct('brand', facetQuery),
      Product.distinct('productType', facetQuery)
    ])
    res.json({
      items: products.map(withoutStockProductImages),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
      facets: {
        categories: categories.sort(),
        brands: brands.sort(),
        productTypes: productTypes.filter(Boolean).sort()
      }
    })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

router.get('/suggestions', async (req, res) => {
  const term = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : ''
  if (!term) return res.json({ items: [] })
  try {
    const marketCode = req.query.market === 'all'
      ? { $in: MARKET_CODES }
      : normalizeMarketCode(req.query.market, 'GB')
    const base = {
      marketCode,
      ...nigeriaCatalogueFilter(marketCode),
      approvalStatus: 'approved',
      planVisibilityStatus: { $ne: 'paused' },
      category: { $in: BEAUTY_CATEGORIES }
    }
    const escaped = escapeSearchTerm(term)
    const prefix = new RegExp(`^${escaped}`, 'i')
    const load = (filter, limit) => Product.find({ ...base, ...filter })
      .select('name brand category image images imageProcessing galleryImageProcessing marketCode price currency catalogueReferenceId')
      .sort({ name: 1, _id: 1 })
      .limit(limit)
      .maxTimeMS(2000)
      .lean()

    const startsWith = await load({ name: prefix }, 6)
    if (startsWith.length === 6) return res.json({ items: startsWith.map(withoutStockProductImages) })
    const related = await load({
      _id: { $nin: startsWith.map(product => product._id) },
      ...matchSearchWords(term, ['name', 'brand', 'category', 'productType', 'jewelleryMaterials'])
    }, 6 - startsWith.length)
    res.json({ items: [...startsWith, ...related].map(withoutStockProductImages) })
  } catch (error) {
    res.status(503).json({ message: 'Product suggestions are temporarily unavailable.' })
  }
})

// GET SELLER PRODUCTS - Seller/Admin only
router.get('/mine', protect, seller, async (req, res) => {
  try {
    const query = hasAdminAccess(req) ? {} : { seller: req.user._id }
    const products = await Product.find(query)
      .populate('seller', 'name email sellerProfile')
      .sort({ createdAt: -1 })
      .lean()
    res.json(products)
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// GET SINGLE PRODUCT - Public
router.get('/:id', async (req, res) => {
  try {
    const nigeriaRequested = normalizeMarketCode(req.query.market, 'GB') === 'NG'
    const product = await Product.findOne({
      _id: req.params.id,
      ...(nigeriaRequested && { marketCode: 'NG', ...nigeriaCatalogueFilter('NG') }),
      approvalStatus: 'approved',
      category: { $in: BEAUTY_CATEGORIES },
      planVisibilityStatus: { $ne: 'paused' }
    }).populate('seller', publicSellerFields)
    if (!product || (product.marketCode === 'NG' && (
      !getOpenMarketCodes().includes('NG') || product.currency !== nigeriaCatalogueFilter('NG').currency
    ))) {
      return res.status(404).json({ message: 'Product not found' })
    }
    res.json(withoutStockProductImages(product))
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// CREATE PRODUCT - Seller only
router.post('/', protect, verifiedSeller, validateProduct, handleValidationErrors, async (req, res) => {
  try {
    const {
      name, price, compareAtPrice, sku, size, productType, countryOfOrigin, jewelleryMaterials,
      barcode, description, ingredients, howToUse, keyBenefits, category,
      image, imageProcessing, images, galleryImageProcessing, variants, brand, countInStock, lowStockThreshold, listingEvidence,
      acceptedPaymentMethods
    } = req.body
    const listingBrand = getSellerListingBrand(req, brand)
    const canonicalProductType = canonicalizeProductType(category, productType)
    if (!listingBrand) {
      return res.status(400).json({ message: 'Add a brand name to your seller profile before submitting a listing.' })
    }
    if (!hasAdminAccess(req)) {
      const sellerPlan = getEffectiveSellerPlan(req.user.sellerProfile)
      const currentListingCount = await Product.countDocuments({
        seller: req.user._id,
        approvalStatus: { $ne: 'rejected' }
      })
      if (currentListingCount >= sellerPlan.activeListingLimit) {
        return res.status(403).json({
          message: `Your ${sellerPlan.label} plan supports up to ${sellerPlan.activeListingLimit} active or pending listings. Upgrade your seller plan or remove an existing listing first.`,
          code: 'SELLER_PLAN_LISTING_LIMIT',
          planCode: sellerPlan.code,
          activeListingLimit: sellerPlan.activeListingLimit
        })
      }
    }
    const marketCode = normalizeMarketCode(
      hasAdminAccess(req) ? req.body.marketCode : req.user.sellerProfile?.marketCode,
      'GB'
    )
    if (marketCode === 'NG' && !getOpenMarketCodes().includes('NG')) {
      return res.status(409).json({ message: 'The Nigeria marketplace is in preparation.' })
    }
    const marketplace = getMarketplaceConfig(marketCode)
    const listingPaymentMethods = normalizePaymentMethods(
      acceptedPaymentMethods,
      req.user.sellerProfile?.acceptedPaymentMethods || ['card'],
      marketCode
    )
    const product = await Product.create({
      name, price, compareAtPrice, sku, size, productType: canonicalProductType, countryOfOrigin, jewelleryMaterials,
      barcode, description, ingredients, howToUse, keyBenefits, category,
      image, images, variants, brand: listingBrand, countInStock, lowStockThreshold,
      imageProcessing: prepareProductImageProcessing(cloudinary, imageProcessing, {
        originalImageUrl: image,
        userId: req.user._id.toString(),
        isAdmin: hasAdminAccess(req)
      }),
      galleryImageProcessing: prepareGalleryImageProcessing(cloudinary, images, galleryImageProcessing, {
        userId: req.user._id.toString(),
        isAdmin: hasAdminAccess(req)
      }),
      marketCode,
      currency: marketplace.currency,
      acceptedPaymentMethods: listingPaymentMethods,
      seller: req.user._id,
      approvalStatus: hasAdminAccess(req) ? 'approved' : 'pending',
      listingEvidence: prepareListingEvidence(listingEvidence, { reviewed: hasAdminAccess(req) }),
      submittedAt: new Date(),
      approvedAt: hasAdminAccess(req) ? new Date() : undefined,
      reviewedAt: hasAdminAccess(req) ? new Date() : undefined,
      rejectionReason: ''
    })
    res.status(201).json(product)
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// UPDATE PRODUCT - Seller only
router.put('/:id', protect, verifiedSeller, validateProduct, handleValidationErrors, async (req, res) => {
  try {
    const product = await Product.findById(req.params.id)
    if (!product) {
      return res.status(404).json({ message: 'Product not found' })
    }
    if (!canManageProduct(product, req)) {
      return res.status(403).json({ message: 'Not authorized to update this product' })
    }

    const allowedFields = [
      'name', 'price', 'compareAtPrice', 'sku', 'size', 'productType',
      'countryOfOrigin', 'barcode', 'description', 'ingredients', 'howToUse', 'jewelleryMaterials',
      'keyBenefits', 'category', 'image', 'images', 'variants', 'brand',
      'countInStock', 'lowStockThreshold', 'listingEvidence', 'acceptedPaymentMethods'
    ]
    allowedFields.forEach((field) => {
      if (Object.prototype.hasOwnProperty.call(req.body, field)) {
        product[field] = req.body[field]
      }
    })
    if (Object.prototype.hasOwnProperty.call(req.body, 'imageProcessing') || Object.prototype.hasOwnProperty.call(req.body, 'image')) {
      product.imageProcessing = prepareProductImageProcessing(cloudinary, req.body.imageProcessing, {
        originalImageUrl: product.image,
        userId: req.user._id.toString(),
        isAdmin: hasAdminAccess(req)
      })
    }
    product.galleryImageProcessing = prepareGalleryImageProcessing(cloudinary, product.images, [
      ...(product.galleryImageProcessing || []),
      ...(req.body.galleryImageProcessing || [])
    ], {
      userId: req.user._id.toString(),
      isAdmin: hasAdminAccess(req)
    })
    if (product.category !== 'Jewellery') product.jewelleryMaterials = undefined
    product.productType = canonicalizeProductType(product.category, product.productType)
    if (!product.productType) {
      return res.status(400).json({ message: 'Choose a product type that belongs to the selected category.' })
    }
    if (!hasAdminAccess(req)) {
      const listingBrand = getSellerListingBrand(req)
      if (!listingBrand) {
        return res.status(400).json({ message: 'Add a brand name to your seller profile before updating a listing.' })
      }
      product.brand = listingBrand
    }
    product.acceptedPaymentMethods = normalizePaymentMethods(
      product.acceptedPaymentMethods,
      req.user.sellerProfile?.acceptedPaymentMethods || ['card'],
      product.marketCode
    )

    if (!hasAdminAccess(req)) {
      product.approvalStatus = 'pending'
      product.rejectionReason = ''
      product.submittedAt = new Date()
      product.approvedAt = undefined
      product.reviewedAt = undefined
      product.listingEvidence = prepareListingEvidence(req.body.listingEvidence)
    } else if (Object.prototype.hasOwnProperty.call(req.body, 'listingEvidence')) {
      product.listingEvidence = prepareListingEvidence(req.body.listingEvidence, { reviewed: true })
    }

    const updatedProduct = await product.save()
    res.json(updatedProduct)
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// DELETE PRODUCT - Seller only
router.delete('/:id', protect, seller, async (req, res) => {
  try {
    const product = await Product.findById(req.params.id)
    if (!product) {
      return res.status(404).json({ message: 'Product not found' })
    }
    if (!canManageProduct(product, req)) {
      return res.status(403).json({ message: 'Not authorized to delete this product' })
    }
    await Product.findByIdAndDelete(req.params.id)
    if (!hasAdminAccess(req)) await enforceSellerPlanVisibility(req.user._id)
    res.json({ message: 'Product deleted successfully' })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

module.exports = router
