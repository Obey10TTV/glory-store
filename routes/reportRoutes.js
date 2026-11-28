const express = require('express')
const mongoose = require('mongoose')
const ListingReport = require('../models/listingReport')
const { FraudCase, fraudReasons } = ListingReport
const Product = require('../models/product')
const Conversation = require('../models/conversation')
const AuditLog = require('../models/auditLog')
const { getReportSlaState, scheduleReportReview } = require('../services/trustSafetyService')
const { captureFraudEvidence } = require('../services/fraudCaseService')
const { sendTrustSafetyAlert } = require('../utils/email')
const { logger } = require('../middleware/logger')
const { protect, admin } = require('../middleware/auth')
const {
  reportLimiter,
  moderationLimiter,
  validateListingReport,
  validateReportReview,
  handleValidationErrors
} = require('../middleware/security')

const router = express.Router()

const recordAudit = async (req, fields) => {
  await AuditLog.create({ actor: req.user._id, requestId: req.requestId || '', ...fields })
}

const sendUrgentReportAlert = (report) => {
  if (!['critical', 'high'].includes(report.priority)) return
  sendTrustSafetyAlert({
    reportId: report._id.toString(),
    listingId: report.listing.toString(),
    reason: report.reason,
    priority: report.priority,
    triageDueAt: report.triageDueAt
  }).catch(error => logger.error({
    type: 'TRUST_SAFETY_ALERT_FAILED',
    reportId: report._id.toString(),
    message: error.message
  }))
}

const findReport = async (id, projection) => (
  await FraudCase.findById(id).select(projection) || await ListingReport.findById(id).select(projection)
)

router.post('/listings/:id', protect, reportLimiter, validateListingReport, handleValidationErrors, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: 'Listing not found.' })
    }
    if (req.user.isEmailVerified === false) {
      return res.status(403).json({ message: 'Verify your email before reporting a listing.' })
    }
    const listing = await Product.findOne({ _id: req.params.id, approvalStatus: 'approved' })
    if (!listing?.seller) return res.status(404).json({ message: 'Listing not found.' })
    if (String(listing.seller) === String(req.user._id)) {
      return res.status(400).json({ message: 'You cannot report your own listing.' })
    }

    const existing = await ListingReport.findOne({ reporter: req.user._id, listing: listing._id })
    if (existing) {
      return res.status(409).json({ message: 'You have already reported this listing. Our team will review it.' })
    }

    const reviewSchedule = scheduleReportReview(req.body.reason)
    const report = await ListingReport.create({
      reporter: req.user._id,
      listing: listing._id,
      seller: listing.seller,
      reason: req.body.reason,
      detail: req.body.detail || '',
      evidence: fraudReasons.includes(req.body.reason)
        ? await captureFraudEvidence({ sellerId: listing.seller, listing })
        : undefined,
      ...reviewSchedule
    })
    await recordAudit(req, {
      action: 'listing_report_created',
      entityType: 'report',
      entityId: report._id.toString(),
      summary: `Confidential report submitted for ${listing._id}`
    })
    sendUrgentReportAlert(report)
    res.status(201).json({ message: 'Thanks. Your confidential report has been sent to Glory Trust & Safety.' })
  } catch (error) {
    res.status(500).json({ message: 'Unable to submit this report.' })
  }
})

router.post('/conversations/:id/payment-fraud', protect, reportLimiter, async (req, res) => {
  try {
    if (req.user.isEmailVerified === false) return res.status(403).json({ message: 'Verify your email before reporting payment fraud.' })
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Conversation not found.' })
    const detail = typeof req.body?.detail === 'string' ? req.body.detail.trim() : ''
    if (detail.length < 10 || detail.length > 1200) {
      return res.status(400).json({ message: 'Describe what happened in 10 to 1200 characters.' })
    }
    const reporter = req.user._id
    const conversation = await Conversation.findOne({
      _id: req.params.id,
      $or: [{ buyer: reporter }, { seller: reporter }]
    }).select('listing buyer seller transactionStatus messages').slice('messages', -30).lean()
    if (!conversation) return res.status(404).json({ message: 'Conversation not found.' })
    const existing = await FraudCase.exists({ reporter, conversation: conversation._id })
    if (existing) return res.status(409).json({ message: 'You have already reported a payment issue in this conversation.' })
    const listing = await Product.findById(conversation.listing).select('name brand price currency').lean()
    const reporterIsSeller = String(conversation.seller) === String(reporter)
    const reason = 'payment_fraud'
    const report = await FraudCase.create({
      reporter,
      conversation: conversation._id,
      listing: conversation.listing,
      seller: conversation.seller,
      reportedAccount: reporterIsSeller ? conversation.buyer : conversation.seller,
      reportedRole: reporterIsSeller ? 'buyer' : 'seller',
      reason,
      detail,
      evidence: await captureFraudEvidence({ sellerId: conversation.seller, listing, conversation }),
      ...scheduleReportReview(reason)
    })
    await recordAudit(req, {
      action: 'payment_fraud_report_created',
      entityType: 'report',
      entityId: report.id,
      summary: 'Confidential payment fraud report created'
    }).catch(() => logger.error({ type: 'FRAUD_CASE_AUDIT_WRITE_FAILED', reportId: report.id }))
    sendUrgentReportAlert(report)
    res.status(201).json({ reference: report._id, message: 'Your confidential payment fraud report was sent to Glory Trust & Safety.' })
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ message: 'You have already reported a payment issue in this conversation.' })
    res.status(500).json({ message: 'Unable to submit this report.' })
  }
})

router.get('/mine', protect, async (req, res) => {
  try {
    const loadReports = (Model) => Model.find({ reporter: req.user._id })
      .select('-reportedAccount')
      .populate('listing', 'name image category')
      .sort({ createdAt: -1 })
      .limit(100)
    const results = await Promise.all([loadReports(ListingReport), loadReports(FraudCase)])
    const reports = results.flat().sort((first, second) => second.createdAt - first.createdAt).slice(0, 100)
    res.json(reports.map(report => ({
      ...report.toJSON(),
      slaState: getReportSlaState(report)
    })))
  } catch (error) {
    res.status(500).json({ message: 'Unable to load your reports.' })
  }
})

router.get('/admin', protect, admin, async (req, res) => {
  try {
    const status = String(req.query.status || '').trim()
    const query = status ? { status } : {}
    const loadReports = (Model) => Model.find(query)
      .select('+adminNote')
      .populate('listing', 'name image brand category approvalStatus')
      .populate('reporter', 'name email')
      .populate('seller', 'name email sellerProfile.storeName sellerProfile.verificationStatus')
      .populate('reviewedBy', 'name email')
      .sort({ createdAt: -1 })
      .limit(200)
    const results = await Promise.all([loadReports(ListingReport), loadReports(FraudCase)])
    const reports = results.flat().sort((first, second) => second.createdAt - first.createdAt).slice(0, 200)
    res.json(reports.map(report => ({
      ...report.toJSON(),
      slaState: getReportSlaState(report)
    })))
  } catch (error) {
    res.status(500).json({ message: 'Unable to load listing reports.' })
  }
})

router.get('/admin/:id/evidence', protect, admin, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Report not found.' })
    const report = await findReport(req.params.id, '+evidence')
    if (!report?.evidence) return res.status(404).json({ message: 'No saved evidence is available for this report.' })
    await recordAudit(req, {
      action: 'fraud_case_evidence_viewed',
      entityType: 'report',
      entityId: report.id,
      summary: 'Restricted fraud case evidence accessed'
    })
    res.json(report.evidence)
  } catch (error) {
    res.status(500).json({ message: 'Unable to load this case evidence.' })
  }
})

router.put('/admin/:id', protect, admin, moderationLimiter, validateReportReview, handleValidationErrors, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: 'Report not found.' })
    }
    const report = await findReport(req.params.id, '+adminNote')
    if (!report) return res.status(404).json({ message: 'Report not found.' })

    const listingAction = req.body.listingAction || 'none'
    if (listingAction !== 'none' && report.reportedRole === 'buyer') {
      return res.status(400).json({ message: 'A buyer fraud report cannot be used to pause or remove the reporting seller’s listing.' })
    }
    report.status = listingAction === 'pause' ? 'in_review' : req.body.status
    report.adminNote = req.body.adminNote || ''
    if (!report.firstReviewedAt && report.status !== 'received') report.firstReviewedAt = new Date()
    const closed = ['actioned', 'dismissed'].includes(report.status)
    report.reviewedAt = closed ? new Date() : undefined
    report.reviewedBy = closed ? req.user._id : undefined
    if (fraudReasons.includes(report.reason)) {
      report.evidenceReviewAt = report.reviewedAt
        ? report.evidenceReviewAt || new Date(report.reviewedAt.getTime() + 30 * 24 * 60 * 60 * 1000)
        : undefined
    }

    if (listingAction !== 'none') {
      const listing = await Product.findById(report.listing)
      if (listing) {
        if (listingAction === 'pause') {
          listing.approvalStatus = 'pending'
          listing.rejectionReason = 'Listing paused for a Trust & Safety review.'
          listing.listingEvidence = listing.listingEvidence || {}
          listing.listingEvidence.status = 'needs_more_information'
        }
        if (listingAction === 'remove') {
          listing.approvalStatus = 'rejected'
          listing.rejectionReason = 'Listing removed after a Trust & Safety review.'
          listing.listingEvidence = listing.listingEvidence || {}
          listing.listingEvidence.status = 'rejected'
        }
        listing.reviewedAt = new Date()
        await listing.save()
      }
    }

    await report.save()
    await recordAudit(req, {
      action: `listing_report_${report.status}`,
      entityType: 'report',
      entityId: report._id.toString(),
      summary: `Report marked ${report.status}${listingAction !== 'none' ? `; listing ${listingAction}d` : ''}`
    })
    res.json(report)
  } catch (error) {
    res.status(500).json({ message: 'Unable to update this report.' })
  }
})

module.exports = router
