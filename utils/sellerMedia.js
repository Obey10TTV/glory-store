const { createHmac, timingSafeEqual } = require('node:crypto')
const Promotion = require('../models/promotion')
const { getEffectiveSellerPlan } = require('../services/marketplaceService')

const paidCampaignWindow = (now = new Date()) => ({
  status: { $in: ['scheduled', 'active'] },
  endsAt: { $gt: now },
  activatedAt: { $type: 'date' }
})

const canCustomizeStorefront = async (seller, marketCode) => (
  require('../services/storefrontBilling').active(seller.sellerProfile, marketCode)
  || getEffectiveSellerPlan(seller.sellerProfile).code !== 'starter'
  || Boolean(await Promotion.exists({ seller: seller._id, marketCode, ...paidCampaignWindow() }))
)

const signMedia = (sellerId, scope, url, mediaType) => createHmac('sha256', process.env.JWT_SECRET)
  .update(JSON.stringify([sellerId.toString(), scope, url, mediaType]))
  .digest('hex')

const verifiedMediaUrl = (sellerId, scope, { url, mediaType, receipt } = {}) => {
  if (typeof url !== 'string' || url.length > 600 || !url.startsWith('https://res.cloudinary.com/')
    || !['image', 'video'].includes(mediaType) || typeof receipt !== 'string' || !/^[a-f0-9]{64}$/.test(receipt)) return null
  const expected = signMedia(sellerId, scope, url, mediaType)
  return timingSafeEqual(Buffer.from(receipt), Buffer.from(expected)) ? url : null
}

module.exports = { paidCampaignWindow, canCustomizeStorefront, signMedia, verifiedMediaUrl }
