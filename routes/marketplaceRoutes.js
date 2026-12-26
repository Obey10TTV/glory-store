const express = require('express')
const { plans, active } = require('../services/storefrontBilling')
const { canCustomizeStorefront } = require('../utils/sellerMedia')
const User = require('../models/user')
const { protect, seller } = require('../middleware/auth')
const { getOpenMarketCodes } = require('../services/regionalOperations')
const { getSellerCommerceStatus } = require('../services/stripeMarketplaceService')
const {
  getDefaultMarketCode,
  getMarketplaceConfig,
  getPromotionPlans,
  getPublicMarkets,
  getSellerPlans,
  normalizeMarketCode
} = require('../services/marketplaceService')
const router = express.Router()

const publicSellerPlan = (plan) => ({
  code: plan.code,
  label: plan.label,
  description: plan.description,
  feeMinor: plan.feeMinor,
  currency: plan.currency,
  marketCode: plan.marketCode,
  billingProvider: plan.billingProvider,
  interval: plan.interval,
  activeListingLimit: plan.activeListingLimit,
  promotionDiscountBps: plan.promotionDiscountBps,
  features: plan.features
})

const publicPromotionPlan = (plan) => ({
  code: plan.code,
  placement: plan.placement,
  label: plan.label,
  description: plan.description,
  feeMinor: plan.feeMinor,
  currency: plan.currency,
  marketCode: plan.marketCode,
  billingProvider: plan.billingProvider,
  durationDays: plan.durationDays,
  recommended: plan.recommended,
  requiresCreative: plan.requiresCreative,
  tier: plan.tier
})

router.get('/markets', (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json({
    defaultMarketCode: getDefaultMarketCode(),
    items: getPublicMarkets(getOpenMarketCodes())
  })
})

router.get('/config', (req, res) => {
  const marketCode = normalizeMarketCode(req.query.market, 'GB')
  const marketplace = getMarketplaceConfig(marketCode)
  res.json({
    ...marketplace,
    storefront: plans(marketCode),
    sellerPlans: getSellerPlans(marketCode).map(publicSellerPlan),
    promotionPlans: getPromotionPlans(marketCode).map(publicPromotionPlan)
  })
})

router.get('/seller/status', protect, seller, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
    if (!user?.isSeller) return res.status(403).json({ message: 'Not authorized as seller' })
    const marketCode = normalizeMarketCode(user.sellerProfile?.marketCode, 'GB')
    const marketplace = getMarketplaceConfig(marketCode)
    res.json({
      ...await getSellerCommerceStatus(user, marketplace),
      marketCode,
      marketName: marketplace.marketName,
      currency: marketplace.currency,
      billingProvider: marketplace.billingProvider,
      directCheckoutEnabled: marketplace.directCheckoutEnabled,
      platformCommissionBps: marketplace.platformCommissionBps,
      billingEnabled: marketplace.billingEnabled,
      promotionBillingEnabled: marketplace.promotionBillingEnabled,
      promotionTermsVersion: marketplace.promotionTermsVersion,
      paymentMethods: marketplace.paymentMethods,
      sellerAcceptedPaymentMethods: marketplace.sellerAcceptedPaymentMethods,
      sellerPlans: getSellerPlans(marketCode).map(publicSellerPlan),
      promotionPlans: getPromotionPlans(marketCode).map(publicPromotionPlan),
      storefront: { ...plans(marketCode), active: active(user.sellerProfile, marketCode), expiresAt: user.sellerProfile.storefrontExpiresAt },
      storefrontImageEnabled: await canCustomizeStorefront(user, marketCode)
    })
  } catch (error) {
    res.status(500).json({ message: 'Unable to load regional seller services.' })
  }
})

module.exports = router
