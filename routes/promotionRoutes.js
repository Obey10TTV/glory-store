const express = require('express')
const { BEAUTY_CATEGORIES } = require('../utils/catalogTaxonomy')
const { withoutStockProductImages } = require('../utils/productImageProcessing')
const Promotion = require('../models/promotion')
const Product = require('../models/product')
const AuditLog = require('../models/auditLog')
const { protect, seller, verifiedSeller } = require('../middleware/auth')
const { validatePromotionCheckout, handleValidationErrors } = require('../middleware/security')
const {
  getPromotionPlan,
  getPromotionPlans,
  normalizeMarketCode,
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
  requiresCreative: plan.requiresCreative
})

router.get('/plans', (req, res) => {
  const marketCode = normalizeMarketCode(req.query.market, 'GB')
  res.json({ marketCode, items: getPromotionPlans(marketCode).map(publicPlan) })
})

router.get('/homepage', async (req, res) => {
  try {
    await runPromotionMaintenance()
    const now = new Date()
    const marketCode = normalizeMarketCode(req.query.market, 'GB')
    const findPublicPromotions = (placement, limit) => Promotion.find({
      marketCode,
      placement,
      status: 'active',
      startsAt: { $lte: now },
      endsAt: { $gt: now },
      ...(placement === 'homepage_featured' ? {} : { creativeReviewStatus: 'approved' })
    })
      .sort({ startsAt: 1, activatedAt: 1, _id: 1 })
      .limit(limit)
      .populate({
        path: 'listing',
        match: { approvalStatus: 'approved', category: { $in: BEAUTY_CATEGORIES }, planVisibilityStatus: { $ne: 'paused' }, countInStock: { $gt: 0 } },
        select: 'name price compareAtPrice currency marketCode category image imageProcessing images brand rating numReviews countInStock variants._id variants.countInStock seller approvalStatus',
        populate: {
          path: 'seller',
          select: 'name sellerProfile.storeName sellerProfile.verificationStatus'
        }
      })
      .lean()

    const [featuredPromotions, videoPromotions, heroPromotions] = await Promise.all([
      findPublicPromotions('homepage_featured', readPromotionCapacity(marketCode, 'homepage_featured')),
      findPublicPromotions('homepage_video', 1),
      findPublicPromotions('homepage_hero', 1)
    ])
    const promotions = [...featuredPromotions, ...videoPromotions, ...heroPromotions]

    const items = promotions
      .filter((promotion) => promotion.listing)
      .map((promotion) => ({
        id: promotion._id,
        placement: promotion.placement,
        label: 'Sponsored',
        endsAt: promotion.endsAt,
        creative: promotion.placement !== 'homepage_featured' ? {
          type: promotion.creativeType || 'video',
          headline: promotion.creativeHeadline,
          copy: promotion.creativeCopy,
          mediaUrl: promotion.creativeMediaUrl,
          ctaLabel: promotion.creativeCtaLabel
        } : null,
        listing: withoutStockProductImages(promotion.listing)
      }))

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
      .populate('listing', 'name image brand category approvalStatus')
      .sort({ createdAt: -1 })
      .limit(50)
    const items = promotions.map((promotion) => {
      const sellerFeedback = promotion.creativeReviewStatus === 'rejected'
        ? promotion.creativeReviewNote
        : (['failed', 'cancelled'].includes(promotion.status) ? promotion.failureReason : '')
      return {
        ...promotion.toJSON(),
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
    if (!plan || !['homepage_video', 'homepage_hero'].includes(plan.placement)) {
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
    if (req.body.creativeSafetyDeclaration !== true) {
      return res.status(400).json({ message: 'Confirm that your creative contains no nudity, illegal content, prohibited claims or deceptive material.' })
    }

    const listing = await Product.findOne({
      _id: req.body.listingId,
      seller: req.user._id,
      marketCode,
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

module.exports = router
