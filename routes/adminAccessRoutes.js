const express = require('express')
const validator = require('validator')
const { admin, protect, superAdmin } = require('../middleware/auth')
const AdminMarketGrant = require('../models/adminMarketGrant')
const AuditLog = require('../models/auditLog')
const User = require('../models/user')
const { marketsForRole, regionalRoles } = require('../services/regionalOperations')

const router = express.Router()
const reviewerRole = 'verification_reviewer'
const durations = [7, 30, 90]
const accountFields = 'email isAdmin isSeller isEmailVerified verificationReviewerAccount twoFactor.enabled privacy.deletionStatus +isSuperAdmin'

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  next()
})
router.use(protect, admin)

router.get('/capability', (req, res) => res.json({ canManage: req.user.isSuperAdmin === true }))
router.use(superAdmin)

const normalizeEmail = value => {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return email.length <= 254 && validator.isEmail(email) ? email : ''
}

const describeAccess = async (account) => {
  const grants = await AdminMarketGrant.find({ account: account._id, role: { $in: regionalRoles } }).sort({ marketCode: 1, role: 1 }).lean()
  return {
    email: account.email,
    admin: Boolean(account.isAdmin),
    superAdmin: Boolean(account.isSuperAdmin),
    seller: Boolean(account.isSeller),
    dedicatedReviewer: Boolean(account.verificationReviewerAccount),
    emailVerified: account.isEmailVerified === true,
    mfaEnabled: account.twoFactor?.enabled === true,
    assignments: grants.map(({ marketCode, role, expiresAt, revokedAt }) => ({ marketCode, role, expiresAt, revokedAt }))
  }
}

router.post('/account/lookup', async (req, res) => {
  const email = normalizeEmail(req.body?.email)
  if (!email) return res.status(400).json({ message: 'Enter a valid Glory account email.' })
  try {
    const account = await User.findOne({ email }).select(accountFields)
    if (!account) return res.status(404).json({ message: 'No Glory account was found for that email.' })
    return res.json(await describeAccess(account))
  } catch {
    return res.status(503).json({ message: 'Admin access records are temporarily unavailable.' })
  }
})

const failure = (status, message) => ({ status, message })
const applyAssignment = async (req, res, mode) => {
  const email = normalizeEmail(req.body?.email)
  const { market, days, role = reviewerRole } = req.body || {}
  const regional = mode.startsWith('regional')
  const assign = mode.endsWith('grant')
  if (!email || (regional && (!regionalRoles.includes(role) || !marketsForRole(role).includes(market) || (assign && !durations.includes(days))))) {
    return res.status(400).json({ message: 'Enter a valid email, marketplace and access duration.' })
  }

  try {
    const result = await User.db.transaction(async session => {
      const account = await User.findOne({ email }).select(accountFields).session(session)
      if (!account) return failure(404, 'No Glory account was found for that email.')
      if (String(account._id) === String(req.user._id) || account.isSuperAdmin) {
        return failure(403, 'Super Admin access and your own role cannot be changed here.')
      }
      if (assign && (account.isEmailVerified !== true || account.twoFactor?.enabled !== true || account.privacy?.deletionStatus === 'pending')) {
        return failure(409, 'The account must verify its email, enable two-factor authentication, and have no pending deletion request.')
      }
      if (regional && (account.isAdmin || account.isSeller)) {
        return failure(409, 'Use a dedicated account with no seller or global Admin role for regional verification.')
      }
      if (!regional && account.verificationReviewerAccount) {
        return failure(409, 'Use a separate account for global administration.')
      }

      const target = { _id: account._id }
      const now = new Date()
      if (regional) {
        const key = { account: account._id, marketCode: market, role }
        if (assign) {
          const update = { approvedBy: req.user._id, expiresAt: new Date(now.getTime() + days * 86400000), revokedAt: null }
          // A write to the account serializes role changes and invalidates pre-enrolment sessions.
          await User.updateOne(target, account.verificationReviewerAccount
            ? { $inc: { __v: 1 } }
            : { $set: { verificationReviewerAccount: true, authSessions: [] } }, { session })
          await AdminMarketGrant.updateOne(key, { $set: update }, { upsert: true, session, runValidators: true })
        } else {
          const revoked = await AdminMarketGrant.updateOne(
            { ...key, revokedAt: null }, { $set: { revokedAt: now } }, { session }
          )
          if (!revoked.modifiedCount) return failure(404, 'There is no current grant for that marketplace.')
        }
      } else {
        if (Boolean(account.isAdmin) === assign) return { unchanged: true }
        await User.updateOne(target, { $set: { isAdmin: assign, authSessions: [] } }, { session })
      }
      await AuditLog.create([{
        actor: req.user._id,
        action: (regional ? (role === reviewerRole ? 'regional_reviewer_' : role + '_') : 'administrator_') + (assign ? 'granted' : 'revoked'),
        entityType: 'user',
        entityId: String(account._id),
        ...(regional && { marketCode: market }),
        summary: regional
          ? (assign ? 'Regional access granted for ' + days + ' days' : 'Regional access revoked')
          : (assign ? 'Administrator role granted' : 'Administrator role revoked'),
        requestId: req.requestId
      }], { session })
      return { updated: true }
    })

    if (result.status) return res.status(result.status).json({ message: result.message })
    return res.json({ message: result.unchanged ? 'That account already has the selected access.' : 'Access updated.' })
  } catch {
    return res.status(503).json({ message: 'The access change could not be saved. Refresh the account before retrying.' })
  }
}

router.put('/regional', (req, res) => applyAssignment(req, res, 'regional-grant'))
router.delete('/regional', (req, res) => applyAssignment(req, res, 'regional-revoke'))
router.put('/global', (req, res) => applyAssignment(req, res, 'global-grant'))
router.delete('/global', (req, res) => applyAssignment(req, res, 'global-revoke'))

module.exports = router
