const crypto = require('node:crypto')
const User = require('../models/user')
const email = require('../utils/email')
const { getAppOrigin } = require('../utils/originPolicy')
const { clearAuthCookies, hashToken } = require('../utils/authSession')
const { logger } = require('../middleware/logger')

const RESET_LIFETIME_MS = 30 * 60 * 1000
const RESEND_INTERVAL_MS = 60 * 1000
const requestMessage = 'If this email has a Glory password, we’ll send a reset link. Check your inbox and spam folder.'
const invalidLink = 'This reset link is invalid or expired. Request a new link.'

const requestPasswordReset = async (req, res) => {
  if (!email.getEmailTransportConfig()?.from) {
    return res.status(503).json({ message: 'Password reset email is temporarily unavailable. Try again later.' })
  }

  try {
    const secret = crypto.randomBytes(32).toString('base64url')
    const now = Date.now()
    const passwordReset = {
      tokenHash: hashToken(secret),
      requestedAt: new Date(now),
      expiresAt: new Date(now + RESET_LIFETIME_MS)
    }
    const account = await User.findOneAndUpdate({
      email: req.body.email,
      password: { $type: 'string', $ne: '' },
      $or: [
        { 'passwordReset.requestedAt': { $exists: false } },
        { 'passwordReset.requestedAt': { $lte: new Date(now - RESEND_INTERVAL_MS) } }
      ]
    }, { $set: { passwordReset } }, { projection: { _id: 1, email: 1 } })

    res.status(202).json({ message: requestMessage })
    if (account) {
      const link = new URL('/reset-password', getAppOrigin())
      link.hash = `token=${account._id}.${secret}`
      // The public response is independent of delivery and identical for every address.
      void email.sendPasswordResetEmail({ to: account.email, link: link.href }).catch(() => {
        logger.error({ type: 'PASSWORD_RESET_EMAIL_FAILED' })
      })
    }
  } catch {
    logger.error({ type: 'PASSWORD_RESET_REQUEST_FAILED' })
    if (!res.headersSent) res.status(503).json({ message: 'Password reset is temporarily unavailable. Try again later.' })
  }
}

const confirmPasswordReset = async (req, res) => {
  const [accountId, secret] = req.body.token.split('.')
  const match = {
    _id: accountId,
    'passwordReset.tokenHash': hashToken(secret),
    'passwordReset.expiresAt': { $gt: new Date() }
  }

  try {
    if (!(await User.exists(match))) return res.status(400).json({ message: invalidLink })

    const password = await User.hashPassword(req.body.password)
    match['passwordReset.expiresAt'] = { $gt: new Date() }
    // Only the first submission of this token may change the password or revoke sessions.
    const result = await User.updateOne(match, {
      $set: {
        password,
        authSessions: [],
        'twoFactor.login': {},
        'twoFactor.disable': {},
        'twoFactor.pending': {},
        'twoFactor.recovery': {}
      },
      $unset: { passwordReset: 1 }
    })
    if (!result.modifiedCount) return res.status(400).json({ message: invalidLink })
    clearAuthCookies(res)
    return res.json({ message: 'Your password was reset. Sign in with your new password.' })
  } catch {
    logger.error({ type: 'PASSWORD_RESET_CONFIRM_FAILED' })
    return res.status(503).json({ message: 'Password reset is temporarily unavailable. Try again later.' })
  }
}

module.exports = { requestPasswordReset, confirmPasswordReset }
