const express = require('express')
const { protect, hasAdminAccess } = require('../middleware/auth')
const Grant = require('../models/adminMarketGrant')
const Requirement = require('../models/regionalRequirement')
const AuditLog = require('../models/auditLog')
const { administrativeMarketCodes, getOpenMarketCodes, setupMarkets } = require('../services/regionalOperations')
const { getRegionalSales } = require('../services/regionalSales')
const regionalSellerRoutes = require('./regionalSellerRoutes')

const router = express.Router()
const roles = ['regional_manager', 'regional_approver']
const deny = res => res.status(403).json({ message: 'Your account does not have this regional permission.' })
const unavailable = res => res.status(503).json({ message: 'Regional operations are temporarily unavailable.' })
const grantFilter = (user, role = { $in: roles }) => ({
  account: user._id, role, marketCode: { $in: administrativeMarketCodes },
  approvedBy: { $exists: true, $nin: [user._id, null] },
  expiresAt: { $gt: new Date() }, revokedAt: null
})
const overview = req => req.user.isSuperAdmin === true && hasAdminAccess(req)

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  next()
})
router.use(protect, (req, res, next) => {
  if (overview(req)) return next()
  const { user, authSession } = req
  if (!user.verificationReviewerAccount || user.isAdmin || user.isSuperAdmin || user.isSeller
    || user.isEmailVerified !== true || !user.twoFactor?.enabled || authSession?.mfaVerified !== true) return deny(res)
  next()
})

router.use('/:market/sellers', regionalSellerRoutes)

router.get('/summary', async (req, res) => {
  try {
    const owner = overview(req)
    const grants = await Grant.find(owner ? {
      revokedAt: null, expiresAt: { $gt: new Date() }, approvedBy: { $ne: null }
    } : grantFilter(req.user, 'regional_manager')).select('account marketCode role expiresAt').lean()
    const codes = owner ? administrativeMarketCodes : getOpenMarketCodes().filter(code => grants.some(grant => grant.marketCode === code))
    if (!codes.length) return deny(res)
    const { salesByMarket } = await getRegionalSales(codes)
    if (!owner) return res.json({ salesByMarket })
    const since = new Date(Date.now() - 30 * 86400000)
    const actions = ['regional_seller_document_approved', 'regional_seller_document_rejected', 'regional_seller_verified', 'regional_requirement_verified', 'regional_requirement_changes_requested']
    const activity = await AuditLog.aggregate([
      { $match: { createdAt: { $gte: since }, marketCode: { $in: codes }, action: { $in: actions } } },
      { $group: { _id: { actor: '$actor', market: '$marketCode', action: '$action' }, count: { $sum: 1 }, last: { $max: '$createdAt' } } }
    ])
    const names = await require('../models/user').find({ _id: { $in: grants.map(grant => grant.account) } }).select('name').lean()
    const staff = grants.map(grant => {
      const records = activity.filter(row => String(row._id.actor) === String(grant.account) && row._id.market === grant.marketCode)
      const count = action => records.find(row => row._id.action === action)?.count || 0
      return {
        name: names.find(user => String(user._id) === String(grant.account))?.name || 'Regional account',
        marketCode: grant.marketCode, role: grant.role, expiresAt: grant.expiresAt,
        approved: count('regional_seller_document_approved'), rejected: count('regional_seller_document_rejected'),
        verified: count('regional_seller_verified'), decisions: count('regional_requirement_verified') + count('regional_requirement_changes_requested')
      }
    })
    return res.json({ salesByMarket, staff })
  } catch { return unavailable(res) }
})

router.get('/', async (req, res) => {
  try {
    const grants = overview(req) ? [] : await Grant.find(grantFilter(req.user)).select('marketCode role').lean()
    const codes = Object.keys(setupMarkets).filter(code => overview(req) || grants.some(grant => grant.marketCode === code))
    const openMarkets = getOpenMarketCodes()
    const sellerMarkets = openMarkets.filter(code => grants.some(grant => grant.marketCode === code && grant.role === 'regional_manager'))
    if (!codes.length && !sellerMarkets.length) return deny(res)
    const records = await Requirement.find({ marketCode: { $in: codes } })
      .select(overview(req) ? 'marketCode key status revision -_id' : 'marketCode key status reference reviewNote revision -_id').lean()
    return res.json({ sellerMarkets, markets: codes.map(code => {
      const { name, currency, requirements } = setupMarkets[code]
      return {
        code, name, currency, status: openMarkets.includes(code) ? 'open' : 'pre_launch',
        roles: grants.filter(grant => grant.marketCode === code).map(grant => grant.role),
        requirements: requirements.map(([key, label]) => ({
          key, label, status: 'not_started', revision: 0,
          ...records.find(record => record.marketCode === code && record.key === key)
        }))
      }
    }) })
  } catch {
    return unavailable(res)
  }
})

router.put('/:market/requirements/:key', async (req, res) => {
  const { market, key } = req.params
  if (!Object.hasOwn(setupMarkets, market) || !setupMarkets[market].requirements.some(([id]) => id === key)) {
    return res.status(404).json({ message: 'Regional requirement not found.' })
  }
  if (overview(req)) return deny(res)

  const { action, revision } = req.body || {}
  const submitting = action === 'submit'
  if (!['submit', 'approve', 'request_changes'].includes(action) || !Number.isSafeInteger(revision) || revision < 0) {
    return res.status(400).json({ message: 'Choose an action and refresh the requirement before retrying.' })
  }
  const reference = typeof req.body.reference === 'string' ? req.body.reference.trim() : ''
  const note = typeof req.body.note === 'string' ? req.body.note.trim() : ''
  if ((submitting && !/^[a-zA-Z0-9][a-zA-Z0-9 _./-]{1,119}$/.test(reference))
    || (!submitting && (!note || note.length > 500))) {
    return res.status(400).json({ message: submitting ? 'Enter a private record reference, such as NG-REG-001.' : 'Enter a decision reason up to 500 characters.' })
  }
  const role = submitting ? 'regional_manager' : 'regional_approver'
  const status = submitting ? 'submitted' : action === 'approve' ? 'verified' : 'changes_requested'
  try {
    const result = await Requirement.db.transaction(async session => {
      const grant = await Grant.findOneAndUpdate({ ...grantFilter(req.user, role), marketCode: market },
        { $inc: { __v: 1 } }, { session })
      if (!grant) return 403

      const current = await Requirement.findOne({ marketCode: market, key }).session(session)
      if ((current?.revision ?? 0) !== revision) return 409
      if (submitting && current && current.status !== 'changes_requested') return 409
      if (!submitting && (!current || current.status !== 'submitted')) return 409
      if (!submitting && String(current.submittedBy) === String(req.user._id)) return 403

      const record = current || new Requirement({ marketCode: market, key })
      record.set(submitting ? {
        status, reference, revision: revision + 1, submittedBy: req.user._id, reviewedBy: null, reviewNote: ''
      } : { status, revision: revision + 1, reviewedBy: req.user._id, reviewNote: note })
      await record.save({ session })
      await AuditLog.create([{
        actor: req.user._id, action: 'regional_requirement_' + status, entityType: 'region',
        entityId: market + ':' + key, marketCode: market,
        summary: submitting ? 'Regional requirement submitted.' : 'Regional review decision recorded.', requestId: req.requestId
      }], { session })
      return 200
    })
    if (result === 403) return deny(res)
    if (result === 409) return res.status(409).json({ message: 'This requirement changed or cannot be updated in its current state. Refresh and try again.' })
    return res.json({ status, revision: revision + 1 })
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: 'The requirement changed. Refresh and try again.' })
    return unavailable(res)
  }
})

module.exports = router
