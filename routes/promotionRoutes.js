const express = require('express')
const { isValidObjectId } = require('mongoose')
const { active } = require('../services/storefrontBilling')
const { BEAUTY_CATEGORIES } = require('../utils/catalogTaxonomy')
const { withoutStockProductImages } = require('../utils/productImageProcessing')
const Promotion = require('../models/promotion')
const Product = require('../models/product')
const AuditLog = require('../models/auditLog')
const { paidCampaignWindow, verifiedMediaUrl } = require('../utils/sellerMedia')
const { protect, seller, verifiedSeller } = require('../middleware/auth')
const { validatePromotionCheckout, handleValidationErrors } = require('../middleware/security')
const {
  getPromotionPlan,
  getPromotionPlans,
  getPromotionTier,
  normalizeMarketCode,
  nigeriaCatalogueFilter,
  pricePromotionForSeller
} = require('../services/marketplaceService')
const {
  getAvailablePromotionStartDates,
  readPromotionCapacity,
  runPromotionMaintenance
} = require('../services/promotionService')

const router = express.Router()

const publicPlan = (plan) => ({
  code: plan.code,
  placement: plan.placement,
  label: plan.label,
  description: plan.description,
  feeMinor: plan.feeMinor,
  feePence: plan.feePence,
  currency: plan.currency,
  marketCode: plan.marketCode,
  billingProvider: plan.billingProvider,
  durationDays: plan.durationDays,
  requiresCreative: plan.requiresCreative,
  tier: plan.tier
})

router.get('/plans', (req, res) => {
  const marketCode = normalizeMarketCode(req.query.market, 'GB')
  res.json({ marketCode, items: getPromotionPlans(marketCode).map(publicPlan) })
})

const storefrontProductFields = 'seller name brand price compareAtPrice currency marketCode category image imageProcessing images galleryImageProcessing rating numReviews countInStock variants._id variants.countInStock'

const visibleListings = {
  approvalStatus: 'approved',
  category: { $in: BEAUTY_CATEGORIES },
  planVisibilityStatus: { $ne: 'paused' }
}

const publicCreative = promotion => ({
  type: promotion.creativeType || 'video',
  headline: promotion.creativeHeadline,
  copy: promotion.creativeCopy,
  mediaUrl: promotion.creativeMediaUrl,
  ctaLabel: promotion.creativeCtaLabel
})

router.get(['/homepage', '/fragrance'], async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    await runPromotionMaintenance()
    const now = new Date()
    const marketCode = normalizeMarketCode(req.query.market, 'GB')
    const findPublicPromotions = (placement, limit) => Promotion.find({
      marketCode,
      placement,
      status: 'active',
      startsAt: { $lte: now },
      endsAt: { $gt: now },
      ...(['homepage_featured', 'fragrance_featured'].includes(placement) ? {} : { creativeReviewStatus: 'approved' })
    })
      .sort({ startsAt: 1, activatedAt: 1, _id: 1 })
      .limit(limit)
      .populate({
        path: 'listing',
        match: {
          ...visibleListings, marketCode, ...nigeriaCatalogueFilter(marketCode), countInStock: { $gt: 0 },
          ...(placement === 'fragrance_featured' && { category: 'Fragrance' })
        },
        select: storefrontProductFields + ' seller approvalStatus',
        populate: {
          path: 'seller',
          select: 'name sellerProfile.storeName sellerProfile.verificationStatus sellerProfile.storefrontMarket sellerProfile.storefrontExpiresAt sellerProfile.storefrontPublished'
        }
      })
      .lean()

    const fragrance = req.path === '/fragrance'
    const promotions = fragrance
      ? await findPublicPromotions('fragrance_featured', readPromotionCapacity(marketCode, 'fragrance_featured'))
      : (await Promise.all([
          findPublicPromotions('homepage_featured', readPromotionCapacity(marketCode, 'homepage_featured')),
          findPublicPromotions('homepage_video', 1),
          findPublicPromotions('homepage_hero', readPromotionCapacity(marketCode, 'homepage_hero'))
        ])).flat()

    const items = promotions
      .filter(promotion => promotion.listing?.seller && String(promotion.listing.seller._id) === String(promotion.seller))
      .map((promotion) => ({
        id: promotion._id,
        placement: promotion.placement,
        label: 'Sponsored',
        endsAt: promotion.endsAt,
        tier: getPromotionTier(promotion.placement, promotion.planCode),
        creative: promotion.creativeReviewStatus === 'approved' && promotion.creativeMediaUrl ? publicCreative(promotion) : null,
        listing: withoutStockProductImages(promotion.listing)
      }))

    if (fragrance) return res.json({ marketCode, items })
    res.json({
      marketCode,
      items,
      listingItems: items.filter((item) => item.placement === 'homepage_featured'),
      videoItems: items.filter((item) => item.placement === 'homepage_video'),
      heroItems: items.filter((item) => item.placement === 'homepage_hero')
    })
  } catch (error) {
    res.status(500).json({ message: 'Unable to load sponsored listings.' })
  }
})

router.get('/storefront/:sellerId', async (req, res) => {
  const { sellerId } = req.params
  const missing = { message: 'This storefront is unavailable.' }
  if (!isValidObjectId(sellerId)) return res.status(404).json(missing)

  try {
    res.setHeader('Cache-Control', 'no-store')
    const marketCode = normalizeMarketCode(req.query.market, 'GB')
    const page = Math.min(1000, Math.max(1, Number.parseInt(req.query.page, 10) || 1))
    const limit = 24
    const filter = { ...visibleListings, seller: sellerId, catalogueReferenceId: null, marketCode, ...nigeriaCatalogueFilter(marketCode) }
    const now = new Date()
    const [firstProduct, total, products, campaigns] = await Promise.all([
      Product.findOne(filter).select('brand seller')
        .populate('seller', 'sellerProfile.storeName sellerProfile.brandName sellerProfile.storefrontTheme sellerProfile.storefrontPublished sellerProfile.storefrontMarket sellerProfile.storefrontExpiresAt sellerProfile.storefrontImageUrl sellerProfile.storefrontStoryImageUrl sellerProfile.storefrontStory sellerProfile.storefrontMotion sellerProfile.storefrontLayouts sellerProfile.storefrontCategories sellerProfile.storefrontSections sellerProfile.storefrontPicks').lean(),
      Product.countDocuments(filter),
      Product.find(filter).select(storefrontProductFields).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit),
      Promotion.find({
        seller: sellerId, marketCode, status: 'active',
        $or: [
          { placement: 'homepage_featured' },
          { placement: { $in: ['homepage_hero', 'homepage_video'] }, creativeReviewStatus: 'approved', creativeMediaUrl: { $ne: '' } }
        ],
        startsAt: { $lte: now }, endsAt: { $gt: now }
      }).sort({ creativeReviewStatus: 1, placement: 1, startsAt: -1 }).limit(8)
        .populate({ path: 'listing', match: { ...filter, countInStock: { $gt: 0 } }, select: '_id' })
        .lean()
    ])
    if (!firstProduct?.seller) return res.status(404).json(missing)

    const profile = firstProduct.seller.sellerProfile
    if (!active(profile, marketCode) || (!profile.storefrontPublished && !campaigns.some(item => item.listing))) return res.status(404).json(missing)
    const categories = (profile?.storefrontCategories || []).filter(category => BEAUTY_CATEGORIES.includes(category))
    const category = req.query.category
    if (category !== undefined) {
      if (!categories.includes(category)) return res.status(404).json(missing)
      const categoryItems = await Product.find({ ...filter, category }).select(storefrontProductFields)
        .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit + 1)
      return res.json({ items: categoryItems.slice(0, limit).map(withoutStockProductImages), more: categoryItems.length > limit })
    }
    const rows = await Promise.all(categories.map(async category => {
      const entries = await Product.find({ ...filter, category }).select(storefrontProductFields)
        .sort({ createdAt: -1, _id: -1 }).limit(limit + 1)
      return { category, items: entries.slice(0, limit).map(withoutStockProductImages), more: entries.length > limit }
    }))
    const picks = profile?.storefrontPicks || []
    const selected = picks.length ? await Product.find({
      ...filter, _id: { $in: picks }, countInStock: { $gt: 0 }
    }).select(storefrontProductFields).limit(4) : []
    const featured = picks.map(id => selected.find(item => String(item._id) === String(id))).filter(Boolean)
    const campaign = campaigns.find(item => item.listing && item.placement !== 'homepage_featured' && item.creativeMediaUrl)
    return res.json({
      store: {
        name: profile?.storeName || profile?.brandName || firstProduct.brand,
        marketCode,
        expiresAt: profile.storefrontExpiresAt,
        ...(profile?.storefrontMotion && { motion: profile.storefrontMotion }),
        ...(profile?.storefrontLayouts && { layouts: profile.storefrontLayouts }),
        ...(rows.length && { rows: rows.filter(row => row.items.length) }),
        ...(profile?.storefrontStoryImageUrl && { storyImageUrl: profile.storefrontStoryImageUrl }),
        ...(profile?.storefrontStory && { story: profile.storefrontStory }),
        ...(profile?.storefrontSections?.length && { sections: profile.storefrontSections }),
        ...(featured.length && { featured: featured.map(withoutStockProductImages) }),
        ...(profile?.storefrontTheme && { theme: profile.storefrontTheme }),
        ...(profile?.storefrontImageUrl && { imageUrl: profile.storefrontImageUrl }),
        ...(campaign && {
          promotion: {
            placement: campaign.placement,
            mediaUrl: campaign.creativeMediaUrl,
            mediaType: campaign.creativeType,
            featuredProductId: campaign.listing._id,
            endsAt: campaign.endsAt
          }
        })
      },
      items: products.map(withoutStockProductImages),
      pagination: { page, total, pages: Math.ceil(total / limit) }
    })
  } catch {
    return res.status(503).json({ message: 'This storefront could not load. Try again shortly.' })
  }
})

router.get('/availability', protect, verifiedSeller, async (req, res) => {
  try {
    const marketCode = normalizeMarketCode(req.user.sellerProfile?.marketCode, 'GB')
    const plan = getPromotionPlan(String(req.query.planCode || ''), marketCode)
    if (!plan) return res.status(400).json({ message: 'Choose an available homepage campaign.' })

    await runPromotionMaintenance()
    const startDates = await getAvailablePromotionStartDates({
      marketCode,
      placement: plan.placement,
      durationDays: plan.durationDays
    })
    res.json({
      marketCode,
      placement: plan.placement,
      durationDays: plan.durationDays,
      capacity: readPromotionCapacity(marketCode, plan.placement),
      startDates
    })
  } catch (error) {
    res.status(500).json({ message: 'Campaign availability could not be loaded.' })
  }
})

router.get('/mine', protect, seller, async (req, res) => {
  try {
    await runPromotionMaintenance()
    const promotions = await Promotion.find({ seller: req.user._id })
      .select('+paymentReference')
      .populate('listing', 'name image brand category approvalStatus')
      .sort({ createdAt: -1 })
      .limit(50)
    const items = promotions.map((promotion) => {
      const sellerFeedback = promotion.creativeReviewStatus === 'rejected'
        ? promotion.creativeReviewNote
        : (['failed', 'cancelled'].includes(promotion.status) ? promotion.failureReason : '')
      return {
        ...promotion.toJSON(),
        ...(promotion.marketCode === 'NG' && promotion.status === 'pending_payment' && { checkoutReference: promotion.paymentReference }),
        sellerFeedback: sellerFeedback || ''
      }
    })
    res.json(items)
  } catch (error) {
    res.status(500).json({ message: 'Unable to load your promotions.' })
  }
})

const submitCreativeDraft = async (req, res) => {
  try {
    const marketCode = normalizeMarketCode(req.user.sellerProfile?.marketCode, 'GB')
    const plan = getPromotionPlan(req.body.planCode, marketCode)
    if (!plan || plan.placement === 'fragrance_featured') {
      return res.status(400).json({ message: 'Choose an available creative homepage campaign.' })
    }

    const headline = String(req.body.creativeHeadline || '').trim()
    const creativeCopy = String(req.body.creativeCopy || '').trim()
    if (headline.length < 4 || creativeCopy.length < 12) {
      return res.status(400).json({ message: 'Add a clear campaign headline and description before review.' })
    }

    const mediaUrl = String(req.body.creativeMediaUrl || '').trim()
    let mediaHost = ''
    let mediaPath = ''
    try {
      const parsedMediaUrl = new URL(mediaUrl)
      mediaHost = parsedMediaUrl.hostname
      mediaPath = decodeURIComponent(parsedMediaUrl.pathname)
    } catch (error) {
      return res.status(400).json({ message: 'Upload the campaign creative through Glory first.' })
    }
    if (
      mediaHost !== 'res.cloudinary.com'
      || !mediaPath.includes('/glory-store/promotions/')
      || !mediaPath.includes(String(req.user._id))
    ) {
      return res.status(400).json({ message: 'Upload the campaign creative through Glory first.' })
    }
    const creativeType = String(req.body.creativeMediaType || 'video').trim().toLowerCase()
    if (!['image', 'video'].includes(creativeType)) {
      return res.status(400).json({ message: 'Upload a valid campaign image or video.' })
    }
    if (plan.placement === 'homepage_video' && creativeType !== 'video') {
      return res.status(400).json({ message: 'Homepage Video campaigns require a video creative.' })
    }
    if ((plan.placement === 'homepage_featured' && creativeType !== 'image')
      || !verifiedMediaUrl(req.user._id, plan.placement, { url: mediaUrl, mediaType: creativeType, receipt: req.body.creativeReceipt })) {
      return res.status(400).json({ message: 'Upload your campaign media through Glory for this placement.' })
    }
    if (req.body.creativeSafetyDeclaration !== true) {
      return res.status(400).json({ message: 'Confirm that your creative contains no nudity, illegal content, prohibited claims or deceptive material.' })
    }

    const listing = await Product.findOne({
      _id: req.body.listingId,
      seller: req.user._id,
      marketCode,
      ...nigeriaCatalogueFilter(marketCode),
      approvalStatus: 'approved',
      category: { $in: BEAUTY_CATEGORIES },
      planVisibilityStatus: { $ne: 'paused' },
      countInStock: { $gt: 0 }
    })
    if (!listing) {
      return res.status(404).json({ message: 'Choose an approved, in-stock listing from this market.' })
    }

    const existing = await Promotion.findOne({
      seller: req.user._id,
      listing: listing._id,
      placement: plan.placement,
      status: { $in: ['pending_review', 'approved_for_payment', 'pending_payment', 'scheduled', 'active'] }
    })
    if (existing) {
      return res.status(409).json({ message: 'This listing already has this type of campaign in review or in progress.' })
    }

    const price = pricePromotionForSeller(plan, req.user.sellerProfile)
    const promotion = await Promotion.create({
      seller: req.user._id,
      listing: listing._id,
      marketCode,
      placement: plan.placement,
      planCode: plan.code,
      label: plan.label,
      baseAmountPence: price.baseFeeMinor,
      discountPence: price.discountMinor,
      amountPence: price.feeMinor,
      sellerPlanCode: price.sellerPlanCode,
      currency: plan.currency,
      durationDays: plan.durationDays,
      paymentProvider: plan.billingProvider,
      creativeType,
      creativeHeadline: headline,
      creativeCopy,
      creativeMediaUrl: mediaUrl,
      creativeCtaLabel: String(req.body.creativeCtaLabel || 'View product').trim(),
      creativeSafetyDeclared: true,
      creativeReviewStatus: 'pending',
      status: 'pending_review'
    })

    await AuditLog.create({
      actor: req.user._id,
      action: `${plan.placement}_submitted`,
      entityType: 'promotion',
      entityId: promotion._id.toString(),
      summary: `${plan.label} submitted for listing ${listing._id}`,
      requestId: req.requestId || ''
    })
    res.status(201).json({
      message: 'Your campaign is in review. Payment is requested only after creative and safety approval.',
      promotion
    })
  } catch (error) {
    res.status(500).json({ message: 'The video campaign could not be submitted.' })
  }
}

router.post('/video-drafts', protect, verifiedSeller, validatePromotionCheckout, handleValidationErrors, submitCreativeDraft)
router.post('/creative-drafts', protect, verifiedSeller, validatePromotionCheckout, handleValidationErrors, submitCreativeDraft)

router.put('/:id/creative', protect, verifiedSeller, async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.sendStatus(404)
    if (req.body.safetyDeclaration !== true) return res.status(400).json({ message: 'Confirm that the replacement meets the advertising terms.' })
    const match = {
      _id: req.params.id,
      seller: req.user._id,
      marketCode: normalizeMarketCode(req.user.sellerProfile.marketCode, 'GB'),
      ...paidCampaignWindow()
    }
    const campaign = await Promotion.findOne(match).select('placement')
    if (!campaign) return res.status(404).json({ message: 'This paid campaign is unavailable or has ended.' })
    const { mediaType } = req.body
    if ((campaign.placement === 'homepage_featured' && mediaType !== 'image')
      || (campaign.placement === 'homepage_video' && mediaType !== 'video')) {
      return res.status(400).json({ message: 'Choose the media format for this campaign.' })
    }
    const url = verifiedMediaUrl(req.user._id, campaign.placement, req.body)
    if (!url) return res.status(400).json({ message: 'Upload the replacement through Glory.' })

    const updated = await Promotion.findOneAndUpdate({
      ...match, endsAt: { $gt: new Date() }, 'creativeReplacement.url': { $exists: false }
    }, {
      $set: { creativeReplacement: { url, mediaType, submittedAt: new Date() } },
      $unset: { creativeReplacementFeedback: 1 }
    })
    if (!updated) return res.status(409).json({ message: 'A replacement is already in review or this campaign has ended.' })
    return res.json({ message: 'Replacement submitted. Your existing ad stays in place during review.' })
  } catch {
    return res.status(503).json({ message: 'Could not submit the replacement. Try again shortly.' })
  }
})

module.exports = router
