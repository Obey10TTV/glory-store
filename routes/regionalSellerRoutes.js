const express = require('express')
const { isObjectIdOrHexString } = require('mongoose')
const User = require('../models/user')
const Grant = require('../models/adminMarketGrant')
const AuditLog = require('../models/auditLog')
const { SellerEvidenceFile, databaseEvidenceId } = require('../models/sellerEvidenceFile')
const { getOpenMarketCodes } = require('../services/regionalOperations')
const { canCompleteSellerReview, completeSellerReview, getRequiredSellerDocumentTypes } = require('../utils/sellerVerification')

const router = express.Router({ mergeParams: true })
const unavailable = res => res.status(503).json({ message: 'Seller reviews are temporarily unavailable.' })
const denied = res => res.status(403).json({ message: 'You cannot review sellers in this marketplace.' })
const notFound = res => res.status(404).json({ message: 'Review record not found.' })
const profileFields = 'sellerProfile isSeller isAdmin isEmailVerified verificationReviewerAccount twoFactor.enabled +isSuperAdmin'

const scope = req => ({
  account: req.user._id, marketCode: req.params.market, role: 'regional_manager', revokedAt: null,
  expiresAt: { $gt: new Date() }, approvedBy: { $exists: true, $nin: [req.user._id, null] }
})

const pendingSellers = req => ({
  _id: { $ne: req.user._id }, isSeller: true, isAdmin: { $ne: true }, isSuperAdmin: { $ne: true },
  verificationReviewerAccount: { $ne: true }, 'sellerProfile.marketCode': req.params.market,
  'sellerProfile.verificationStatus': 'pending', 'sellerProfile.submittedAt': { $type: 'date' }
})

const recordAudit = (req, action, seller, session) => AuditLog.create([{
  actor: req.user._id, action, entityType: 'seller', entityId: String(seller),
  marketCode: req.params.market, summary: 'Regional seller evidence review.', requestId: req.requestId
}], session ? { session } : {})

router.use(async (req, res, next) => {
  if (!req.user.verificationReviewerAccount || !(await getOpenMarketCodes()).includes(req.params.market)) return denied(res)
  try {
    if (!await Grant.exists(scope(req))) return denied(res)
    next()
  } catch {
    return unavailable(res)
  }
})

router.get('/', async (req, res) => {
  const before = req.query.before
  if (before !== undefined && (typeof before !== 'string' || !isObjectIdOrHexString(before))) {
    return res.status(400).json({ message: 'Invalid review page.' })
  }
  try {
    const criteria = pendingSellers(req)
    if (before) criteria._id.$lt = before
    const sellers = await User.find(criteria).select('sellerProfile.brandName sellerProfile.documents').sort({ _id: -1 }).limit(21).lean()
    await recordAudit(req, 'regional_seller_queue_read', req.params.market)
    return res.json({
      items: sellers.slice(0, 20).map(({ _id, sellerProfile }) => ({
        id: _id, brand: sellerProfile.brandName,
        documents: (sellerProfile.documents || []).filter(document => document.type !== 'identity').map(document => ({
          id: document._id, type: document.type, status: document.status,
          available: Boolean(databaseEvidenceId(document.publicId))
        }))
      })),
      next: sellers.length > 20 ? sellers[19]._id : null
    })
  } catch {
    return unavailable(res)
  }
})

router.get('/:id/documents/:documentId', async (req, res) => {
  const { id, documentId } = req.params
  if (![id, documentId].every(value => isObjectIdOrHexString(value))) return notFound(res)
  try {
    const criteria = pendingSellers(req)
    criteria._id.$eq = id
    const seller = await User.findOne(criteria).select('sellerProfile.documents')
    const document = seller?.sellerProfile?.documents?.id(documentId)
    const storageId = document?.type !== 'identity' && databaseEvidenceId(document?.publicId)
    const file = storageId && await SellerEvidenceFile.findOne({ _id: storageId, seller: seller._id }).select('+content')
    if (!file) return notFound(res)
    await recordAudit(req, 'regional_seller_document_read', seller._id)
    res.attachment(document.mimeType === 'application/pdf' ? 'seller-evidence.pdf' : 'seller-evidence.webp')
    res.set('X-Content-Type-Options', 'nosniff')
    return res.send(file.content)
  } catch {
    return unavailable(res)
  }
})

router.put('/:id/documents/:documentId', async (req, res) => {
  const { id, documentId } = req.params
  if (![id, documentId].every(value => isObjectIdOrHexString(value))) return notFound(res)
  const { status, confirmedMarketCode } = req.body || {}
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : ''
  if (!['approved', 'rejected'].includes(status) || note.length > 500 || (status === 'rejected' && !note)) {
    return res.status(400).json({ message: 'Choose a decision and provide a reason when requesting changes.' })
  }
  try {
    const result = await User.db.transaction(async session => {
      const grant = await Grant.findOneAndUpdate(scope(req), { $inc: { __v: 1 } }, { session })
      if (!grant) return 403
      const criteria = pendingSellers(req)
      criteria._id.$eq = id
      const seller = await User.findOne(criteria).select(profileFields).session(session)
      if (!seller) return 404
      const profile = seller.sellerProfile
      const document = profile.documents.id(documentId)
      const fileId = document?.type !== 'identity' && databaseEvidenceId(document?.publicId)
      if (!fileId || !await SellerEvidenceFile.exists({ _id: fileId, seller: seller._id }).session(session)) return 404
      if (document.status !== 'pending') return 409
      if (document.type === 'address' && status === 'approved' && confirmedMarketCode !== req.params.market) return 400

      document.set({ status, note, reviewedAt: new Date(), reviewedBy: req.user._id })
      if (status === 'rejected' && getRequiredSellerDocumentTypes(profile).includes(document.type)) {
        profile.verificationStatus = 'rejected'
        profile.verificationNote = ''
        profile.reviewedAt = document.reviewedAt
      }
      const verified = canCompleteSellerReview(seller)
      if (verified) completeSellerReview(profile, req.user._id)
      profile.auditTrail.push({ action: 'document_' + status, note: document.type, actor: req.user._id })
      await seller.save({ session })
      await recordAudit(req, 'regional_seller_document_' + status, seller._id, session)
      if (verified) await recordAudit(req, 'regional_seller_verified', seller._id, session)
      return 200
    })
    if (result === 403) return denied(res)
    if (result === 404) return notFound(res)
    if (result === 409) return res.status(409).json({ message: 'This document has already been reviewed. Refresh the queue.' })
    if (result === 400) return res.status(400).json({ message: 'Confirm the address is in the assigned market.' })
    return res.json({ message: 'Review saved.' })
  } catch (error) {
    if (['DocumentNotFoundError', 'VersionError'].includes(error.name)) {
      return res.status(409).json({ message: 'The seller record changed. Refresh the queue.' })
    }
    return unavailable(res)
  }
})

module.exports = router
