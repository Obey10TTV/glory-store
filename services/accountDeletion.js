const User = require('../models/user')
const Order = require('../models/order')
const Product = require('../models/product')
const Promotion = require('../models/promotion')
const { SellerEvidenceFile } = require('../models/sellerEvidenceFile')
const { hasOpenFraudCase } = require('./fraudCaseService')
const { sendOtpEmail } = require('../utils/email')
const { recordAudit } = require('../utils/audit')
const { clearAuthCookies } = require('../utils/authSession')
const { generateOtp, createOtpChallenge, verifyOtpChallenge, OTP_MAX_ATTEMPTS } = require('../utils/otp')
const { logger } = require('../middleware/logger')

const invalidCode = 'Enter the valid deletion code from your email or request a new one.'

const eligibility = async (user, req, session = null) => {
  if (user.isAdmin) return { status: 403, message: 'Contact Glory support to close an administrator account.' }
  if (!user.email || user.isEmailVerified === false) {
    return { status: 403, message: 'Verify your account email before deleting your account.' }
  }
  if (user.twoFactor?.enabled && req.authSession?.mfaVerified !== true) {
    return { status: 403, message: 'Sign in again with two-factor authentication before deleting your account.' }
  }

  const openOrder = await Order.exists({
    $and: [
      { $or: [{ buyer: user._id }, { 'orderItems.seller': user._id }] },
      { $or: [
        { status: { $in: ['Pending', 'Processing', 'Shipped', 'CancellationRequested'] } },
        { 'dispute.status': { $in: ['Open', 'UnderReview'] } },
        { refundStatus: { $in: ['Requested', 'Processing'] } },
      ] },
    ],
  }).session(session)
  if (openOrder || await hasOpenFraudCase(user._id, session)) {
    return { status: 409, message: 'Resolve active orders, refunds or safety cases with Glory support before deleting this account.' }
  }

  if (user.isSeller) {
    const { membershipProvider, membershipStatus, activationStatus } = user.sellerProfile || {}
    const activeBooking = await Promotion.exists({
      seller: user._id,
      $or: [
        { status: 'pending_payment' },
        { status: { $in: ['scheduled', 'active'] }, endsAt: { $gt: new Date() } },
      ],
    }).session(session)
    if (activeBooking || activationStatus === 'pending' || (membershipProvider === 'stripe' && ['active', 'pending', 'past_due'].includes(membershipStatus))) {
      return { status: 409, message: 'Resolve your active seller plan, campaign or payment with Glory support before deleting this account.' }
    }
  }
  return null
}

const userSessionFilter = (req, email) => ({
  _id: req.user._id,
  email,
  isAdmin: { $ne: true },
  isEmailVerified: { $ne: false },
  authSessions: { $elemMatch: { sessionId: req.authSessionId, expiresAt: { $gt: new Date() } } },
})

const challengeIdentity = challenge => ({
  'accountDeletionChallenge.codeHash': challenge.codeHash,
  'accountDeletionChallenge.lastSentAt': challenge.lastSentAt,
  'accountDeletionChallenge.sessionId': challenge.sessionId,
  'accountDeletionChallenge.email': challenge.email,
})

const startAccountDeletion = async (req, res) => {
  const problem = await eligibility(req.user, req)
  if (problem) return res.status(problem.status).json({ message: problem.message })

  const code = generateOtp()
  const challenge = { ...createOtpChallenge(code), sessionId: req.authSessionId, email: req.user.email }
  const account = await User.findOneAndUpdate({
    ...userSessionFilter(req, challenge.email),
    'accountDeletionChallenge.lastSentAt': { $not: { $gt: new Date(Date.now() - 60_000) } },
  }, { $set: { accountDeletionChallenge: challenge } }).select('_id')
  if (!account) return res.status(429).json({ message: 'Wait 60 seconds before requesting another deletion code.' })

  try {
    await sendOtpEmail({ to: challenge.email, code, purpose: 'delete-account' })
  } catch {
    await User.updateOne({ _id: account._id, ...challengeIdentity(challenge) }, { $unset: { accountDeletionChallenge: 1 } })
    return res.status(503).json({ message: 'We could not send the deletion code. Try again shortly.' })
  }
  return res.json({ message: 'We sent a deletion code to your account email. It expires in 10 minutes.' })
}

const confirmAccountDeletion = async (req, res) => {
  const user = await User.findById(req.user._id).select('+accountDeletionChallenge')
  const challenge = user?.accountDeletionChallenge
  if (!challenge?.codeHash || challenge.sessionId !== req.authSessionId || challenge.email !== user.email) {
    return res.status(400).json({ message: invalidCode })
  }

  const match = () => ({
    ...userSessionFilter(req, challenge.email),
    ...challengeIdentity(challenge),
    'accountDeletionChallenge.expiresAt': { $gt: new Date() },
    'accountDeletionChallenge.attempts': { $lt: OTP_MAX_ATTEMPTS },
  })
  const result = verifyOtpChallenge(challenge, req.body.otp)
  if (!result.valid) {
    await User.updateOne(match(), { $inc: { 'accountDeletionChallenge.attempts': 1 } })
    return res.status(400).json({ message: result.message })
  }

  const outcome = await User.db.transaction(async session => {
    const current = await User.findOne(match()).session(session)
    if (!current) return { status: 400, message: invalidCode }
    const problem = await eligibility(current, req, session)
    if (problem) return problem

    const deleted = await User.deleteOne(match(), { session })
    if (!deleted.deletedCount) return { status: 400, message: invalidCode }
    if (current.isSeller) {
      await SellerEvidenceFile.deleteMany({ seller: current._id }, { session })
      await Product.updateMany({ seller: current._id }, { $set: { planVisibilityStatus: 'paused' } }, { session })
      await Promotion.updateMany({ seller: current._id, status: { $in: ['pending_review', 'approved_for_payment'] } }, {
        $set: { status: 'cancelled' },
        $unset: { slotNumber: 1 },
      }, { session })
    }
    return null
  })
  if (outcome) return res.status(outcome.status).json({ message: outcome.message })

  clearAuthCookies(res)
  await recordAudit(req, {
    action: 'privacy_account_deleted', entityType: 'privacy', entityId: user._id.toString(),
    summary: 'Account deleted after email verification',
  })
  return res.json({ message: 'Your Glory account has been deleted.' })
}

const handleDeletion = handler => async (req, res) => {
  try {
    return await handler(req, res)
  } catch {
    logger.error({ type: 'ACCOUNT_DELETION_ERROR', userId: req.user._id })
    return res.status(503).json({ message: 'Account deletion is temporarily unavailable. Try again shortly.' })
  }
}

module.exports = {
  startAccountDeletion: handleDeletion(startAccountDeletion),
  confirmAccountDeletion: handleDeletion(confirmAccountDeletion),
}
