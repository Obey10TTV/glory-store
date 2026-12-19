const jwt = require('jsonwebtoken')
const User = require('../models/user')
const { ACCESS_COOKIE, SESSION_IDLE_MS } = require('../utils/authSession')
const { getSellerActivationStatus, canSellAfterActivation } = require('../services/sellerActivation')
const { getMarketplaceConfig } = require('../services/marketplaceService')
const { getJwtVerificationOptions } = require('../utils/runtimeSecurity')
const { hasApprovedSellerProfile } = require('../utils/sellerVerification')

const reviewerSessionRoutes = new Set([
  'GET /profile',
  'GET /sessions',
  'DELETE /sessions',
  'DELETE /sessions/:sessionId',
  'POST /2fa/enable/start',
  'POST /2fa/enable/confirm',
  'POST /2fa/recovery/start',
  'POST /2fa/recovery/confirm'
])

const isReviewerSessionRoute = req => ['/api/admin/verification', '/api/admin/regional-operations'].includes(req.baseUrl)
  || (req.baseUrl === '/api/users' && reviewerSessionRoutes.has(`${req.method} ${req.route?.path}`))

// Protect any route - must be logged in
const protect = async (req, res, next) => {
  const cookieToken = req.cookies?.[ACCESS_COOKIE]
  const token = cookieToken

  if (token) {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET, getJwtVerificationOptions())
      if (decoded.type !== 'access' || !Number.isFinite(decoded.exp)) {
        return res.status(401).json({ message: 'Not authorized, invalid token type' })
      }
      req.user = await User.findById(decoded.id).select(
        '-password -emailVerification -twoFactor.pending -twoFactor.login -twoFactor.disable -twoFactor.recovery +isSuperAdmin'
      )
      if (!req.user) {
        return res.status(401).json({ message: 'User not found' })
      }

      if (!decoded.sessionId) {
        return res.status(401).json({ message: 'Session has expired' })
      }
      const activeSession = req.user.authSessions?.find(
        (session) => session.sessionId === decoded.sessionId
          && new Date(session.expiresAt).getTime() > Date.now()
          && new Date(session.lastUsedAt || session.createdAt).getTime() + SESSION_IDLE_MS > Date.now()
      )
      if (!activeSession) {
        return res.status(401).json({ message: 'Session has expired' })
      }
      req.authSessionId = decoded.sessionId
      req.authSession = activeSession
      if (req.user.verificationReviewerAccount && !isReviewerSessionRoute(req)) {
        return res.status(403).json({ message: 'This account is restricted to the verification workspace.' })
      }
      next()
    } catch (error) {
      return res.status(401).json({ message: 'Not authorized, token failed' })
    }
  } else {
    return res.status(401).json({ message: 'Not authorized, no token' })
  }
}

const hasAdminAccess = (req) => Boolean(
  req.user?.isAdmin && !req.user.verificationReviewerAccount
  && req.user.twoFactor?.enabled && req.authSession?.mfaVerified === true
)

// Admin only
const admin = (req, res, next) => {
  if (hasAdminAccess(req)) {
    next()
  } else {
    res.status(403).json({ message: 'Sign in with two-factor authentication to access administrator features.' })
  }
}

const superAdmin = (req, res, next) => {
  if (req.user?.isSuperAdmin && hasAdminAccess(req)) return next()
  return res.status(403).json({ message: 'Not authorized for administrator role management.' })
}

// Seller only
const seller = (req, res, next) => {
  if (req.user?.isSeller || hasAdminAccess(req)) {
    next()
  } else {
    res.status(403).json({ message: 'Not authorized as seller' })
  }
}

// Listing submissions are limited to sellers who completed the trust flow.
const verifiedSeller = async (req, res, next) => {
  if (hasAdminAccess(req)) {
    return next()
  }

  if (!req.user?.isSeller) {
    return res.status(403).json({ message: 'Not authorized as seller' })
  }

  if (req.user.isEmailVerified === false) {
    return res.status(403).json({ message: 'Verify your email before managing listings.' })
  }

  if (!hasApprovedSellerProfile(req.user.sellerProfile)) {
    return res.status(403).json({ message: 'Your seller profile must be verified before submitting listings.' })
  }

  if (!req.user.twoFactor?.enabled) {
    return res.status(403).json({ message: 'Enable two-factor authentication before managing listings.' })
  }

  try {
    const marketplace = getMarketplaceConfig(req.user.sellerProfile?.marketCode)
    if (marketplace.sellerActivationRequired && !canSellAfterActivation(await getSellerActivationStatus(req.user, marketplace))) {
      return res.status(403).json({ message: 'Pay the one-time seller activation fee before uploading or submitting products.' })
    }
  } catch {
    return res.status(503).json({ message: 'Seller activation could not be checked. Try again shortly.' })
  }
  return next()
}

module.exports = { protect, admin, superAdmin, seller, verifiedSeller, hasAdminAccess }
