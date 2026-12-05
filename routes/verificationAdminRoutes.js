const express = require('express')
const { isObjectIdOrHexString } = require('mongoose')
const { protect } = require('../middleware/auth')
const AdminMarketGrant = require('../models/adminMarketGrant')
const AuditLog = require('../models/auditLog')
const User = require('../models/user')
const { MARKET_CODES } = require('../services/marketplaceService')

const router = express.Router()
const queueStatuses = ['pending', 'verified', 'rejected']
const queueFields = 'sellerProfile.brandName sellerProfile.marketCode sellerProfile.verificationStatus sellerProfile.submittedAt'
const pageSize = 25

const deny = res => res.status(403).json({ message: 'Verification access is unavailable for this account or marketplace.' })
const unavailable = res => res.status(503).json({ message: 'Verification records are temporarily unavailable.' })

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  next()
})

router.use(protect, async (req, res, next) => {
  const { user, authSession } = req
  if (!user.verificationReviewerAccount || user.isAdmin || user.isSuperAdmin || user.isSeller
    || user.isEmailVerified !== true || user.twoFactor?.enabled !== true || authSession?.mfaVerified !== true) {
    return deny(res)
  }

  try {
    const grants = await AdminMarketGrant.find({
      account: user._id,
      approvedBy: { $exists: true, $nin: [user._id, null] },
      role: 'verification_reviewer',
      revokedAt: null,
      expiresAt: { $gt: new Date() },
      marketCode: { $in: MARKET_CODES }
    }).select('marketCode -_id').sort({ marketCode: 1 }).lean()
    req.verificationMarkets = grants.map(grant => grant.marketCode)
    if (!req.verificationMarkets.length) return deny(res)
    return next()
  } catch {
    return unavailable(res)
  }
})

router.get('/access', (req, res) => res.json({ markets: req.verificationMarkets }))

const requireMarket = (req, res, next) => {
  if (!req.verificationMarkets.includes(req.params.market)) return deny(res)
  return next()
}

const recordAccess = (req, action, entityId) => AuditLog.create({
  actor: req.user._id,
  action,
  entityType: 'seller',
  entityId,
  marketCode: req.params.market,
  summary: 'Read-only verification metadata accessed',
  requestId: req.requestId
})

const queueEntry = ({ _id, sellerProfile }) => ({
  id: _id,
  brand: sellerProfile.brandName,
  market: sellerProfile.marketCode,
  status: sellerProfile.verificationStatus,
  submittedAt: sellerProfile.submittedAt
})

router.get('/:market/sellers', requireMarket, async (req, res) => {
  const status = req.query.status ?? 'pending'
  const requestedPage = req.query.page ?? '1'
  if (!queueStatuses.includes(status) || typeof requestedPage !== 'string' || !/^[1-9]\d{0,3}$/.test(requestedPage) || Number(requestedPage) > 1000) {
    return res.status(400).json({ message: 'Choose a supported verification status and page.' })
  }
  try {
    const sellers = await User.find({
      isSeller: true, 'sellerProfile.marketCode': req.params.market, 'sellerProfile.verificationStatus': status
    }).select(queueFields).sort({ 'sellerProfile.submittedAt': -1, _id: -1 })
      .skip((Number(requestedPage) - 1) * pageSize).limit(pageSize + 1).lean()
    await recordAccess(req, 'verification_queue_read', req.params.market)
    return res.json({ items: sellers.slice(0, pageSize).map(queueEntry), hasNextPage: sellers.length > pageSize })
  } catch {
    return unavailable(res)
  }
})

router.get('/:market/sellers/:id', requireMarket, async (req, res) => {
  const notFound = () => res.status(404).json({ message: 'Verification record not found.' })
  if (!isObjectIdOrHexString(req.params.id)) return notFound()
  try {
    const seller = await User.findOne({
      _id: req.params.id, isSeller: true, 'sellerProfile.marketCode': req.params.market,
      'sellerProfile.verificationStatus': { $in: queueStatuses }
    }).select(queueFields).lean()
    if (!seller) return notFound()
    await recordAccess(req, 'verification_record_read', String(seller._id))
    return res.json(queueEntry(seller))
  } catch {
    return unavailable(res)
  }
})

module.exports = router
