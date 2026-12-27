const express = require('express')
const router = express.Router()
const bcrypt = require('bcryptjs')
const User = require('../models/user')
const Order = require('../models/order')
const Product = require('../models/product')
const Review = require('../models/review')
const { protect } = require('../middleware/auth')
const { requestPasswordReset, confirmPasswordReset } = require('../services/passwordReset')
const { startAccountDeletion, confirmAccountDeletion } = require('../services/accountDeletion')
const {
  authLimiter,
  otpLimiter,
  otpAccountLimiter,
  validatePasswordReset,
  validateRegister,
  validateLogin,
  validateGoogleAuth,
  validateGoogleLink,
  validateEmailOtp,
  validateEmailOnly,
  validateOtpOnly,
  validateSecondFactor,
  validateSellerProfile,
  validateUpdateProfile,
  handleValidationErrors
} = require('../middleware/security')
const {
  generateOtp,
  createOtpChallenge,
  isInCooldown,
  verifyOtpChallenge,
  updateLoginChallenge,
  generateRecoveryCodes,
  hashRecoveryCode,
  consumeRecoveryCode
} = require('../utils/otp')
const { getGoogleAuthOptions, verifyGoogleCredential } = require('../utils/googleAuth')
const { sendOtpEmail } = require('../utils/email')
const { logger, sanitizeErrorMessage } = require('../middleware/logger')
const { recordAudit } = require('../utils/audit')
const { getSellerReviewEvidence, isSellerProfileComplete, hasVerifiedSellerIdentity, hasApprovedSellerProfile, canCompleteSellerReview, completeSellerReview } = require('../utils/sellerVerification')
const { canCustomizeStorefront, verifiedMediaUrl } = require('../utils/sellerMedia')
const { taxEncryptionKey, normalizeNationalInsuranceNumber, encryptNationalInsuranceNumber } = require('../utils/ukSellerTax')
const {
  getMarketplaceConfig,
  normalizeMarketCode,
  normalizePaymentMethods
} = require('../services/marketplaceService')
const {
  REFRESH_COOKIE,
  clearAuthCookies,
  rotateRefreshSession,
  createSession,
  hashToken,
  issueCsrfToken,
  setAuthCookies,
} = require('../utils/authSession')

const getAuthPayload = (user) => {
  const safeUser = typeof user.toJSON === 'function' ? user.toJSON() : user
  return {
    _id: safeUser._id,
    name: safeUser.name,
    email: safeUser.email,
    isSeller: safeUser.isSeller,
    isAdmin: safeUser.isAdmin,
    verificationReviewerAccount: safeUser.verificationReviewerAccount === true,
    isEmailVerified: safeUser.isEmailVerified !== false,
    twoFactorEnabled: Boolean(user.twoFactor?.enabled),
    sellerProfile: safeUser.sellerProfile,
    privacy: safeUser.privacy
  }
}

const establishSession = async (user, req, res, { mfaVerified = false } = {}) => {
  const now = Date.now()
  user.authSessions = (user.authSessions || [])
    .filter((session) => new Date(session.expiresAt).getTime() > now)
    .slice(-4)

  const { refreshToken, session } = createSession(req)
  session.mfaVerified = mfaVerified
  user.authSessions.push(session)
  user.$where = { ...user.$where, password: user.password ?? null }
  await user.save()
  setAuthCookies(res, { userId: user._id, sessionId: session.sessionId, refreshToken })
}

const completeAuthentication = async (user, req, res) => {
  if (user.twoFactor?.enabled) {
    await sendTwoFactorLoginCode(user)
    return res.json({
      requiresTwoFactor: true,
      email: user.email,
      message: 'Enter the verification code sent to your email.'
    })
  }

  await establishSession(user, req, res)
  return res.json(getAuthPayload(user))
}

const waitError = () => {
  const error = new Error('Please wait 60 seconds before requesting another code.')
  error.statusCode = 429
  return error
}

const sendChallenge = async (user, challenge, assignChallenge, purpose) => {
  if (isInCooldown(challenge)) {
    throw waitError()
  }

  const otp = generateOtp()
  assignChallenge(createOtpChallenge(otp))
  if (purpose === 'login-2fa') user.$where = { ...user.$where, password: user.password ?? null }
  await user.save()
  try {
    await sendOtpEmail({ to: user.email, code: otp, purpose })
  } catch (error) {
    if (purpose !== 'enable-2fa') throw error

    // Invalidate only this failed attempt and preserve the resend cooldown.
    const pending = user.twoFactor.pending
    await User.updateOne({
      _id: user._id,
      'twoFactor.pending.codeHash': pending.codeHash,
      'twoFactor.pending.lastSentAt': pending.lastSentAt
    }, { $unset: { 'twoFactor.pending.codeHash': 1, 'twoFactor.pending.expiresAt': 1 } })
    const failure = new Error('Two-factor setup email unavailable')
    failure.setupDeliveryFailed = true
    throw failure
  }
}

const sendEmailVerification = (user) => (
  sendChallenge(
    user,
    user.emailVerification,
    (challenge) => {
      user.emailVerification = challenge
    },
    'verify-email'
  )
)

const sendEmailVerificationSafely = async (user) => {
  try {
    await sendEmailVerification(user)
    return true
  } catch (error) {
    if (error.statusCode === 429) throw error
    logger.error({
      type: 'VERIFICATION_EMAIL_FAILED',
      userId: user._id,
      message: sanitizeErrorMessage(error.message)
    })
    return false
  }
}

const verificationDeliveryFailure = (res, user) => {
  // This response contains fixed public copy and the signup details needed to retry.
  res.locals.isPublicVerificationFailure = true
  return res.status(503).json({
    requiresEmailVerification: true,
    verificationDeliveryFailed: true,
    email: user.email,
    isSeller: Boolean(user.isSeller),
    message: 'Your account was saved, but the verification email could not be delivered. Try sending a new code shortly.'
  })
}

const ensureTwoFactor = (user) => {
  if (!user.twoFactor) {
    user.twoFactor = {}
  }

  user.twoFactor.enabled = Boolean(user.twoFactor.enabled)
  user.twoFactor.pending = user.twoFactor.pending || {}
  user.twoFactor.login = user.twoFactor.login || {}
  user.twoFactor.disable = user.twoFactor.disable || {}
}

const sendTwoFactorLoginCode = (user) => (
  ensureTwoFactor(user),
  sendChallenge(
    user,
    user.twoFactor?.login,
    (challenge) => {
      user.twoFactor.login = challenge
    },
    'login-2fa'
  )
)

const sendTwoFactorSetupCode = (user) => (
  ensureTwoFactor(user),
  sendChallenge(
    user,
    user.twoFactor?.pending,
    (challenge) => {
      user.twoFactor.pending = challenge
    },
    'enable-2fa'
  )
)

const sendTwoFactorDisableCode = (user) => (
  ensureTwoFactor(user),
  sendChallenge(
    user,
    user.twoFactor?.disable,
    (challenge) => {
      user.twoFactor.disable = challenge
    },
    'disable-2fa'
  )
)

const handleRouteError = (res, error) => {
  const status = error.statusCode || 500
  res.status(status).json({
    message: status >= 500 && process.env.NODE_ENV === 'production'
      ? 'Something went wrong on our end'
      : error.message
  })
}

// CSRF BOOTSTRAP
router.get('/csrf', (req, res) => {
  res.json({ csrfToken: issueCsrfToken(res) })
})

// Google client IDs are public identifiers. The credential itself is still verified server-side.
router.get('/auth-options', (req, res) => {
  res.json({ google: getGoogleAuthOptions() })
})

// ROTATE REFRESH SESSION
router.post('/refresh', async (req, res) => {
  try {
    const refreshToken = req.cookies?.[REFRESH_COOKIE]
    if (!refreshToken) {
      clearAuthCookies(res)
      return res.status(401).json({ message: 'Refresh session is missing' })
    }

    const rotation = await rotateRefreshSession(User, refreshToken)
    if (!rotation) {
      return res.status(401).json({ message: 'Refresh session has expired' })
    }

    setAuthCookies(res, {
      userId: rotation.user._id,
      sessionId: rotation.sessionId,
      refreshToken: rotation.refreshToken
    })

    res.json(getAuthPayload(rotation.user))
  } catch (error) {
    handleRouteError(res, error)
  }
})

router.post('/logout', async (req, res) => {
  try {
    const refreshToken = req.cookies?.[REFRESH_COOKIE]
    if (refreshToken) {
      await User.updateOne(
        { 'authSessions.tokenHash': hashToken(refreshToken) },
        { $pull: { authSessions: { tokenHash: hashToken(refreshToken) } } }
      )
    }
    clearAuthCookies(res)
    res.json({ message: 'Signed out securely' })
  } catch (error) {
    clearAuthCookies(res)
    handleRouteError(res, error)
  }
})

// REGISTER
router.post('/register', validateRegister, handleValidationErrors, async (req, res) => {
  try {
    const { name, email, password, isSeller, brandName } = req.body
    const marketCode = normalizeMarketCode(req.body.marketCode, 'GB')
    const marketplace = getMarketplaceConfig(marketCode)

    const userExists = await User.findOne({ email })

    if (userExists) {
      if (userExists.isEmailVerified === false) {
        if (!(await userExists.matchPassword(password))) {
          return res.status(400).json({ message: 'This email already has a pending signup. Sign in with its original password to continue verification.' })
        }
        if (!(await sendEmailVerificationSafely(userExists))) {
          return verificationDeliveryFailure(res, userExists)
        }
        return res.status(202).json({
          requiresEmailVerification: true,
          email: userExists.email,
          message: 'We sent a new verification code to your email.'
        })
      }

      return res.status(400).json({ message: isSeller
        ? 'This email already has a Glory account. Sign in, then choose Sell on Glory.'
        : 'User already exists' })
    }

    const user = await User.create({
      name,
      email,
      password,
      isSeller: isSeller || false,
      isEmailVerified: false,
      sellerProfile: isSeller ? {
        brandName: String(brandName || '').trim(),
        marketCode,
        country: marketplace.marketName,
        activationCurrency: marketplace.currency,
        membershipCurrency: marketplace.currency,
        acceptedPaymentMethods: ['card']
      } : undefined
    })

    if (!(await sendEmailVerificationSafely(user))) {
      return verificationDeliveryFailure(res, user)
    }

    res.status(201).json({
      requiresEmailVerification: true,
      email: user.email,
      isSeller: user.isSeller,
      message: 'We sent a verification code to your email.'
    })
  } catch (error) {
    handleRouteError(res, error)
  }
})

router.post('/forgot-password', otpLimiter, otpAccountLimiter, validateEmailOnly, handleValidationErrors, requestPasswordReset)
router.post('/reset-password', otpLimiter, validatePasswordReset, handleValidationErrors, confirmPasswordReset)

// LOGIN
router.post('/login', validateLogin, handleValidationErrors, async (req, res) => {
  try {
    const { email, password } = req.body

    const user = await User.findOne({ email })

    if (!user) {
      return res.status(401).json({ message: 'Invalid email or password' })
    }

    const isMatch = await bcrypt.compare(password, user.password)

    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid email or password' })
    }

    if (user.isEmailVerified === false) {
      if (!(await sendEmailVerificationSafely(user))) {
        return verificationDeliveryFailure(res, user)
      }
      return res.status(403).json({
        requiresEmailVerification: true,
        email: user.email,
        message: 'Please verify your email before signing in. We sent you a new code.'
      })
    }

    if (user.twoFactor?.enabled) {
      await sendTwoFactorLoginCode(user)
      return res.json({
        requiresTwoFactor: true,
        email: user.email,
        message: 'Enter the verification code sent to your email.'
      })
    }

    await establishSession(user, req, res)
    res.json(getAuthPayload(user))
  } catch (error) {
    handleRouteError(res, error)
  }
})

// GOOGLE SIGN-UP AND SIGN-IN
router.post('/google', validateGoogleAuth, handleValidationErrors, async (req, res) => {
  try {
    const profile = await verifyGoogleCredential(req.body.credential)
    let user = await User.findOne({ googleSubject: profile.subject }).select('+googleSubject')

    if (!user) {
      const emailAccount = await User.findOne({ email: profile.email }).select('+googleSubject')

      if (emailAccount) {
        return res.status(409).json({
          requiresGoogleLink: true,
          email: profile.email,
          message: 'This email already has a Glory account. Enter its password once to link Google securely.'
        })
      }

      const marketCode = normalizeMarketCode(req.body.marketCode, 'GB')
      const marketplace = getMarketplaceConfig(marketCode)
      user = await User.create({
        name: profile.name,
        email: profile.email,
        googleSubject: profile.subject,
        avatar: profile.avatar,
        isEmailVerified: true,
        isSeller: req.body.isSeller === true,
        sellerProfile: req.body.isSeller === true ? {
          brandName: String(req.body.brandName || '').trim(),
          marketCode,
          country: marketplace.marketName,
          activationCurrency: marketplace.currency,
          membershipCurrency: marketplace.currency,
          acceptedPaymentMethods: ['card']
        } : undefined
      })
    } else {
      if (user.isEmailVerified === false) {
        user.isEmailVerified = true
        user.emailVerification = {}
      }
      if (!user.avatar && profile.avatar) {
        user.avatar = profile.avatar
      }
      if (user.isModified()) {
        await user.save()
      }
    }

    return completeAuthentication(user, req, res)
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ message: 'A Glory account already uses this Google identity.' })
    }
    return handleRouteError(res, error)
  }
})

// LINK GOOGLE TO AN EXISTING PASSWORD ACCOUNT
router.post('/google/link', validateGoogleLink, handleValidationErrors, async (req, res) => {
  try {
    const profile = await verifyGoogleCredential(req.body.credential)
    const user = await User.findOne({ email: profile.email }).select('+googleSubject')

    if (!user || !user.password) {
      return res.status(401).json({ message: 'Account linking could not be verified.' })
    }

    if (user.googleSubject && user.googleSubject !== profile.subject) {
      return res.status(409).json({ message: 'This account is already linked to another Google identity.' })
    }

    if (!(await user.matchPassword(req.body.password))) {
      return res.status(401).json({ message: 'Account linking could not be verified.' })
    }

    user.googleSubject = profile.subject
    user.isEmailVerified = true
    user.emailVerification = {}
    if (!user.avatar && profile.avatar) {
      user.avatar = profile.avatar
    }
    await user.save()

    return completeAuthentication(user, req, res)
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({ message: 'This Google identity is already linked to another account.' })
    }
    return handleRouteError(res, error)
  }
})

// VERIFY EMAIL OTP
router.post('/verify-email', validateEmailOtp, handleValidationErrors, async (req, res) => {
  try {
    const { email, otp } = req.body
    const user = await User.findOne({ email })

    if (!user) {
      return res.status(400).json({ message: 'Verification code is invalid.' })
    }

    if (user.isEmailVerified !== false) {
      return res.status(400).json({ message: 'This email is already verified. Please sign in.' })
    }

    const challenge = user.emailVerification
    const result = verifyOtpChallenge(challenge, otp)
    const verifiedUser = await updateLoginChallenge(User, {
      userId: user._id,
      path: 'emailVerification',
      challenge,
      valid: result.valid,
      conditions: { isEmailVerified: false },
      set: { isEmailVerified: true }
    })
    if (!result.valid || !verifiedUser) {
      return res.status(400).json({ message: result.message || 'Verification code is invalid.' })
    }

    await establishSession(verifiedUser, req, res)
    res.json(getAuthPayload(verifiedUser))
  } catch (error) {
    handleRouteError(res, error)
  }
})

// RESEND EMAIL OTP
router.post('/resend-verification', validateEmailOnly, handleValidationErrors, async (req, res) => {
  try {
    const { email } = req.body
    const user = await User.findOne({ email })

    if (user && user.isEmailVerified === false) {
      if (!(await sendEmailVerificationSafely(user))) {
        return verificationDeliveryFailure(res, user)
      }
    }

    res.json({
      requiresEmailVerification: true,
      email,
      message: 'If that email needs verification, a new code has been sent.'
    })
  } catch (error) {
    handleRouteError(res, error)
  }
})

// VERIFY LOGIN 2FA OTP
router.post('/2fa/verify-login', validateSecondFactor, handleValidationErrors, async (req, res) => {
  try {
    const { email, otp } = req.body
    const user = await User.findOne({ email })

    if (!user || !user.twoFactor?.enabled) {
      return res.status(400).json({ message: 'Verification code is invalid.' })
    }

    const isOtp = /^\d{6}$/.test(otp)
    const recoveryResult = isOtp
      ? null
      : consumeRecoveryCode(user.twoFactor.recoveryCodeHashes || [], otp)
    const challenge = user.twoFactor.login
    const result = isOtp
      ? verifyOtpChallenge(challenge, otp)
      : { valid: recoveryResult.valid, message: 'Recovery code is invalid or has already been used.' }
    const conditions = { 'twoFactor.enabled': true, isEmailVerified: { $ne: false } }
    let pull
    if (recoveryResult?.valid) {
      const recoveryHash = hashRecoveryCode(otp)
      conditions['twoFactor.recoveryCodeHashes'] = recoveryHash
      pull = { 'twoFactor.recoveryCodeHashes': recoveryHash }
    }
    const verifiedUser = await updateLoginChallenge(User, {
      userId: user._id,
      path: 'twoFactor.login',
      challenge,
      valid: result.valid,
      conditions,
      pull
    })
    if (!result.valid || !verifiedUser) {
      return res.status(400).json({ message: result.message || 'Verification code is invalid or expired.' })
    }

    await establishSession(verifiedUser, req, res, { mfaVerified: true })
    res.json(getAuthPayload(verifiedUser))
  } catch (error) {
    handleRouteError(res, error)
  }
})

// START 2FA SETUP
router.post('/2fa/enable/start', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('+googleSubject')

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    if (user.twoFactor?.enabled) {
      return res.status(400).json({ message: 'Two-factor authentication is already enabled.' })
    }

    await sendTwoFactorSetupCode(user)

    res.json({ message: 'We sent a two-factor setup code to your email.' })
  } catch (error) {
    if (error.setupDeliveryFailed) {
      logger.warn({ type: 'TWO_FACTOR_SETUP_EMAIL_FAILED', requestId: req.requestId })
      res.locals.isPublicVerificationFailure = true
      return res.status(503).json({
        message: 'Glory could not send your security code. Two-factor authentication is still off. Contact Glory support with the reference below.',
        requestId: req.requestId
      })
    }
    handleRouteError(res, error)
  }
})

// CONFIRM 2FA SETUP
router.post('/2fa/enable/confirm', protect, validateOtpOnly, handleValidationErrors, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('+googleSubject')

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    const challenge = user.twoFactor?.pending
    const result = verifyOtpChallenge(challenge, req.body.otp)
    const recoveryCodes = generateRecoveryCodes()
    const updated = await updateLoginChallenge(User, {
      userId: user._id,
      path: 'twoFactor.pending',
      challenge,
      valid: result.valid,
      conditions: { 'twoFactor.enabled': { $ne: true } },
      set: {
        'twoFactor.enabled': true,
        'twoFactor.login': {},
        'twoFactor.recoveryCodeHashes': recoveryCodes.map(hashRecoveryCode)
      }
    })
    if (!result.valid || !updated) {
      return res.status(400).json({ message: result.message || 'Request a new two-factor setup code.' })
    }

    res.json({ ...getAuthPayload(updated), recoveryCodes })
  } catch (error) {
    handleRouteError(res, error)
  }
})

// START 2FA DISABLE
router.post('/2fa/disable/start', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    if (!user.twoFactor?.enabled) {
      return res.status(400).json({ message: 'Two-factor authentication is not enabled.' })
    }

    await sendTwoFactorDisableCode(user)

    res.json({ message: 'We sent a two-factor disable code to your email.' })
  } catch (error) {
    handleRouteError(res, error)
  }
})

// CONFIRM 2FA DISABLE
router.post('/2fa/disable/confirm', protect, validateOtpOnly, handleValidationErrors, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    const challenge = user.twoFactor?.disable
    const result = verifyOtpChallenge(challenge, req.body.otp)
    const updated = await updateLoginChallenge(User, {
      userId: user._id,
      path: 'twoFactor.disable',
      challenge,
      valid: result.valid,
      conditions: { 'twoFactor.enabled': true, 'authSessions.sessionId': req.authSessionId },
      set: {
        'twoFactor.enabled': false,
        'twoFactor.login': {},
        'twoFactor.recovery': {},
        'twoFactor.recoveryCodeHashes': [],
        'authSessions.$[].mfaVerified': false
      }
    })
    if (!result.valid || !updated) {
      return res.status(400).json({ message: result.message || 'Request a new two-factor disable code.' })
    }

    res.json(getAuthPayload(updated))
  } catch (error) {
    handleRouteError(res, error)
  }
})

router.post('/2fa/recovery/start', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
    if (!user?.twoFactor?.enabled) {
      return res.status(400).json({ message: 'Enable two-factor authentication first.' })
    }
    ensureTwoFactor(user)
    await sendChallenge(
      user,
      user.twoFactor.recovery,
      (challenge) => { user.twoFactor.recovery = challenge },
      'recovery-2fa'
    )
    res.json({ message: 'We sent a code to confirm recovery code regeneration.' })
  } catch (error) {
    handleRouteError(res, error)
  }
})

router.post('/2fa/recovery/confirm', protect, validateOtpOnly, handleValidationErrors, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
    if (!user?.twoFactor?.enabled) {
      return res.status(400).json({ message: 'Enable two-factor authentication first.' })
    }
    const challenge = user.twoFactor.recovery
    const result = verifyOtpChallenge(challenge, req.body.otp)
    const recoveryCodes = generateRecoveryCodes()
    const updated = await updateLoginChallenge(User, {
      userId: user._id,
      path: 'twoFactor.recovery',
      challenge,
      valid: result.valid,
      conditions: { 'twoFactor.enabled': true },
      set: { 'twoFactor.recoveryCodeHashes': recoveryCodes.map(hashRecoveryCode) }
    })
    if (!result.valid || !updated) {
      return res.status(400).json({ message: result.message || 'Request a new recovery confirmation code.' })
    }
    res.json({ message: 'New recovery codes created.', recoveryCodes })
  } catch (error) {
    handleRouteError(res, error)
  }
})

// Role elevation is deliberately not available through the general account API.
// Super-admin role changes live in the dedicated audited admin route.
router.put('/makeadmin', protect, (req, res) => {
  res.status(410).json({ message: 'This endpoint has been retired. Use the audited administrator role-management workflow.' })
})

// GET PROFILE
router.get('/profile', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('-password')

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    res.json(user)
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

router.get('/sessions', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('authSessions')
    const sessions = (user?.authSessions || [])
      .filter((session) => new Date(session.expiresAt).getTime() > Date.now())
      .map((session) => ({
        sessionId: session.sessionId,
        deviceLabel: session.deviceLabel,
        createdAt: session.createdAt,
        lastUsedAt: session.lastUsedAt,
        expiresAt: session.expiresAt,
        current: session.sessionId === req.authSessionId
      }))
      .sort((a, b) => new Date(b.lastUsedAt) - new Date(a.lastUsedAt))
    res.json(sessions)
  } catch (error) {
    handleRouteError(res, error)
  }
})

router.delete('/sessions/:sessionId', protect, async (req, res) => {
  try {
    await User.updateOne(
      { _id: req.user._id },
      { $pull: { authSessions: { sessionId: req.params.sessionId } } }
    )
    if (req.params.sessionId === req.authSessionId) {
      clearAuthCookies(res)
    }
    res.json({ message: 'Session revoked' })
  } catch (error) {
    handleRouteError(res, error)
  }
})

router.delete('/sessions', protect, async (req, res) => {
  try {
    await User.updateOne({ _id: req.user._id }, { $set: { authSessions: [] } })
    clearAuthCookies(res)
    res.json({ message: 'All sessions revoked' })
  } catch (error) {
    handleRouteError(res, error)
  }
})

router.get('/privacy/export', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
    if (!user) return res.status(404).json({ message: 'User not found' })

    const [orders, products, reviews] = await Promise.all([
      Order.find({ buyer: user._id }).sort({ createdAt: -1 }).lean(),
      Product.find({ seller: user._id }).sort({ createdAt: -1 }).lean(),
      Review.find({ reviewer: user._id })
        .select('listing rating comment verifiedInteraction status publishedAt createdAt')
        .populate('listing', 'name')
        .sort({ createdAt: -1 })
        .lean()
    ])
    user.privacy.exportRequestedAt = new Date()
    await user.save()
    await recordAudit(req, {
      action: 'privacy_export_created', entityType: 'privacy', entityId: user._id.toString(),
      summary: 'User downloaded a personal data export'
    })

    res.setHeader('Content-Disposition', `attachment; filename="glory-data-${user._id}.json"`)
    res.json({
      exportedAt: new Date().toISOString(),
      account: user.toObject(),
      orders: orders.map(order => {
        const {
          sellerAllocations,
          platformFeeTotalPence,
          processorFeePence,
          platformNetPence,
          paymentSourceId,
          transferGroup,
          ...buyerOrder
        } = order
        return {
          ...buyerOrder,
          supportNotes: (order.supportNotes || []).filter(note => note.visibility !== 'admin')
        }
      }),
      sellerProducts: products,
      reviews
    })
  } catch (error) {
    handleRouteError(res, error)
  }
})

router.post('/privacy/deletion/start', protect, otpLimiter, startAccountDeletion)
router.post('/privacy/deletion/confirm', protect, otpLimiter, validateOtpOnly, handleValidationErrors, confirmAccountDeletion)

router.route('/privacy/deletion-request').all(protect, (req, res) => res.status(410).json({
  message: 'Open Account privacy to delete your account using an email verification code.'
}))

router.post('/seller/setup', protect, authLimiter, async (req, res) => {
  try {
    const brandName = typeof req.body?.brandName === 'string' ? req.body.brandName.trim() : ''
    const marketCode = req.body?.marketCode
    if (brandName.length < 2 || brandName.length > 80 || !['GB', 'US', 'CA', 'NG'].includes(marketCode)) {
      return res.status(400).json({ message: 'Enter a brand name and choose a supported marketplace.' })
    }
    if (req.user.isEmailVerified === false) {
      return res.status(403).json({ message: 'Verify your account email before setting up a seller profile.' })
    }
    if (req.user.isSeller) return res.json(getAuthPayload(req.user))
    if (req.user.isAdmin) return res.status(403).json({ message: 'Use a buyer account to set up a seller profile.' })

    const marketplace = getMarketplaceConfig(marketCode)
    const user = await User.findOneAndUpdate({
      _id: req.user._id, isSeller: { $ne: true }, isAdmin: { $ne: true }, isEmailVerified: { $ne: false },
    }, { $set: {
      isSeller: true,
      'sellerProfile.brandName': brandName,
      'sellerProfile.marketCode': marketCode,
      'sellerProfile.country': marketplace.marketName,
      'sellerProfile.activationCurrency': marketplace.currency,
      'sellerProfile.membershipCurrency': marketplace.currency,
      'sellerProfile.acceptedPaymentMethods': ['card'],
    } }, { new: true, runValidators: true })

    if (!user) {
      const existing = await User.findOne({ _id: req.user._id, isSeller: true })
      return existing ? res.json(getAuthPayload(existing)) : res.status(409).json({ message: 'Your account changed. Reload and try again.' })
    }
    await recordAudit(req, {
      action: 'seller_profile_enabled', entityType: 'user', entityId: user._id.toString(),
      summary: 'Buyer enabled seller setup on the existing account'
    })
    return res.json(getAuthPayload(user))
  } catch (error) {
    return handleRouteError(res, error)
  }
})

router.route('/seller/uk-tax-number')
  .all(protect, (req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    const { sellerProfile } = req.user
    if (!req.user.isSeller || req.user.isEmailVerified === false || sellerProfile?.marketCode !== 'GB'
      || sellerProfile?.businessType === 'registered_business' || !hasVerifiedSellerIdentity(sellerProfile)
      || !req.user.twoFactor?.enabled || req.authSession?.mfaVerified !== true) {
      return res.status(403).json({ message: 'This field is for individual UK sellers signed in with two-factor authentication after the photo ID check.' })
    }
    return next()
  })
  .get(async (req, res) => {
    try {
      const saved = await User.exists({ _id: req.user._id, 'sellerProfile.ukTaxNumberCiphertext': { $exists: true } })
      return res.json({ enabled: Boolean(taxEncryptionKey()), saved: Boolean(saved) })
    } catch {
      return res.status(503).json({ message: 'Tax details are temporarily unavailable.' })
    }
  })
  .put(authLimiter, async (req, res) => {
    const key = taxEncryptionKey()
    if (!key) return res.status(503).json({ message: 'Glory is not collecting National Insurance numbers yet.' })
    const number = normalizeNationalInsuranceNumber(req.body.nationalInsuranceNumber)
    if (!number) return res.status(400).json({ message: 'Enter two letters, six digits and a final letter from A to D.' })
    try {
      const { sellerProfile } = req.user
      const saved = await User.updateOne({
        _id: req.user._id,
        isSeller: true,
        isEmailVerified: { $ne: false },
        'twoFactor.enabled': true,
        'authSessions.sessionId': req.authSessionId,
        'sellerProfile.marketCode': 'GB',
        'sellerProfile.businessType': { $ne: 'registered_business' },
        'sellerProfile.identityVerification.status': sellerProfile.identityVerification?.status
      }, {
        $set: { 'sellerProfile.ukTaxNumberCiphertext': encryptNationalInsuranceNumber(number, req.user._id, key) }
      })
      if (!saved.matchedCount) return res.status(409).json({ message: 'Your account changed. Sign in again and retry.' })
      return res.json({ enabled: true, saved: true })
    } catch {
      return res.status(503).json({ message: 'Your National Insurance number could not be saved.' })
    }
  })

// UPDATE SELLER PROFILE
// Finalize older submitted reviews that already have all required approvals.
router.post('/seller-profile/review-status', protect, async (req, res, next) => {
  try {
    let user = await User.findById(req.user._id).select('+googleSubject')
    if (!user?.isSeller) return res.status(403).json({ message: 'Seller account required.' })

    if (canCompleteSellerReview(user)) {
      user.$where = { updatedAt: user.updatedAt }
      completeSellerReview(user.sellerProfile)
      try {
        await user.save()
      } catch (error) {
        if (!['DocumentNotFoundError', 'VersionError'].includes(error.name)) throw error
        user = await User.findById(req.user._id).select('+googleSubject').select('-password')
        if (!user) return res.status(404).json({ message: 'User not found' })
      }
    }

    return res.set('Cache-Control', 'private, no-store').json(getAuthPayload(user))
  } catch (error) {
    return next(error)
  }
})

router.put('/seller-profile', protect, validateSellerProfile, handleValidationErrors, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('+googleSubject')

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    if (!user.isSeller) {
      return res.status(403).json({ message: 'Only sellers can update seller profiles' })
    }

    const hasBrandNameUpdate = Object.prototype.hasOwnProperty.call(req.body, 'brandName')
    const previousBrandName = String(user.sellerProfile.brandName || '').trim()
    const requestedBrandName = String(req.body.brandName || '').trim()
    if (hasBrandNameUpdate && requestedBrandName.length < 2) {
      return res.status(400).json({ message: 'Brand name must be between 2 and 80 characters.' })
    }

    const allowedFields = [
      'brandName',
      'storeName',
      'storefrontTheme',
      'storefrontMotion',
      'storefrontLayouts',
      'storefrontCategories',
      'storefrontSections',
      'storefrontPicks',
      'storefrontStory',
      'storefrontPublished',
      'bio',
      'businessEmail',
      'phone',
      'city',
      'province',
      'country',
      'marketCode',
      'website',
      'instagram',
      'businessType',
      'taxStatus',
      'returnPolicy',
      'returnPolicyDetail',
      'responseTimeCommitment',
      'acceptedPaymentMethods'
    ]

    const currentMarketCode = normalizeMarketCode(user.sellerProfile.marketCode, 'GB')
    const previousTaxStatus = user.sellerProfile.taxStatus
    const requestedMarketCode = Object.prototype.hasOwnProperty.call(req.body, 'marketCode')
      ? normalizeMarketCode(req.body.marketCode, currentMarketCode)
      : currentMarketCode
    if (requestedMarketCode !== currentMarketCode && user.sellerProfile.verificationStatus === 'verified') {
      return res.status(409).json({ message: 'Your verified store country is fixed. Contact Glory support to request a change.' })
    }
    if (req.body.storefrontPicks?.length) {
      const count = await Product.countDocuments({
        _id: { $in: req.body.storefrontPicks }, seller: user._id, marketCode: currentMarketCode,
        approvalStatus: 'approved', planVisibilityStatus: { $ne: 'paused' }, catalogueReferenceId: null
      })
      if (count !== req.body.storefrontPicks.length) {
        return res.status(400).json({ message: 'Choose only your approved products in this market.' })
      }
    }
    for (const [field, scope] of [['storefrontImage', 'storefront'], ['storefrontStoryImage', 'storefront_story']]) {
      if (!Object.hasOwn(req.body, field)) continue
      if (req.body[field] === null) {
        user.sellerProfile[field + 'Url'] = ''
      } else {
        if (!hasApprovedSellerProfile(user.sellerProfile) || !user.twoFactor?.enabled || req.authSession?.mfaVerified !== true
          || requestedMarketCode !== currentMarketCode || !await canCustomizeStorefront(user, currentMarketCode)) {
          return res.status(403).json({ message: 'Sign in with two-factor authentication and activate storefront image access to save photos.' })
        }
        const url = verifiedMediaUrl(user._id, scope, { ...req.body[field], mediaType: 'image' })
        if (!url) return res.status(400).json({ message: 'Upload the storefront banner through Glory.' })
        user.sellerProfile[field + 'Url'] = url
      }
    }
    if (requestedMarketCode !== currentMarketCode
      && user.sellerProfile.activationStatus === 'pending'
      && (!user.sellerProfile.activationCheckoutExpiresAt || user.sellerProfile.activationCheckoutExpiresAt > new Date())) {
      return res.status(409).json({ message: 'Complete seller activation or wait for the open checkout to expire before changing market.' })
    }
    if (
      requestedMarketCode !== user.sellerProfile.marketCode
      && user.sellerProfile.membershipPlanCode !== 'starter'
      && ['active', 'pending', 'past_due'].includes(user.sellerProfile.membershipStatus)
    ) {
      return res.status(409).json({
        message: 'Change or finish the current paid seller plan before moving this store to another market.'
      })
    }

    if (requestedMarketCode !== currentMarketCode) {
      const reference = user.sellerProfile.activationPaymentReference
      user.$where = {
        ...user.$where,
        'sellerProfile.activationPaymentReference': reference || { $in: [null, ''] }
      }
      user.sellerProfile.verificationStatus = 'incomplete'
      user.sellerProfile.verificationNote = ''
      user.sellerProfile.submittedAt = undefined
      user.sellerProfile.reviewedAt = undefined
      for (const document of user.sellerProfile.documents || []) {
        if (['address', 'tax'].includes(document.type)) {
          document.status = 'pending'
          document.note = ''
          document.reviewedAt = undefined
          document.reviewedBy = undefined
        }
      }
    }

    allowedFields.forEach((field) => {
      if (Object.prototype.hasOwnProperty.call(req.body, field)) {
        user.sellerProfile[field] = req.body[field]
      }
    })

    if (previousTaxStatus !== 'registered' && user.sellerProfile.taxStatus === 'registered'
      && !user.sellerProfile.documents?.some(document => document.type === 'tax' && document.status === 'approved')) {
      user.sellerProfile.verificationStatus = 'incomplete'
      user.sellerProfile.submittedAt = undefined
      user.sellerProfile.reviewedAt = undefined
    }

    if (req.body.storefrontPublished === true && !require('../services/storefrontBilling').active(user.sellerProfile, requestedMarketCode)) {
      return res.status(403).json({ message: 'Choose a storefront term before publishing.' })
    }
    if (user.sellerProfile.storefrontPublished && String(user.sellerProfile.storeName || '').trim().length < 2) {
      return res.status(400).json({ message: 'Add a public store name before publishing your storefront.' })
    }
    const marketplace = getMarketplaceConfig(requestedMarketCode)
    user.sellerProfile.marketCode = requestedMarketCode
    user.sellerProfile.country = marketplace.marketName
    if (user.sellerProfile.activationStatus === 'unpaid') user.sellerProfile.activationCurrency = marketplace.currency
    user.sellerProfile.membershipCurrency = marketplace.currency
    user.sellerProfile.acceptedPaymentMethods = normalizePaymentMethods(
      user.sellerProfile.acceptedPaymentMethods,
      ['card'],
      requestedMarketCode
    )

    if (req.body.submitForReview) {
      if (user.isEmailVerified === false || !user.twoFactor?.enabled) {
        return res.status(403).json({ message: 'Verify your email and enable two-factor authentication before submitting your seller profile.' })
      }
      if (!isSellerProfileComplete(user.sellerProfile)) {
        return res.status(400).json({
          message: 'Complete your brand name, store name, business email, phone, city and region before submitting for verification.'
        })
      }

      if (!hasVerifiedSellerIdentity(user.sellerProfile)) {
        return res.status(400).json({
          message: 'Complete the hosted government photo-ID check before submitting your seller profile.'
        })
      }

      const evidence = getSellerReviewEvidence(user.sellerProfile)
      if (evidence.rejected.length) {
        return res.status(400).json({ message: 'Replace the rejected verification documents before resubmitting.' })
      }
      if (evidence.missing.length) {
        return res.status(400).json({ message: `Upload all required verification documents first: ${evidence.missing.join(', ')}` })
      }
      if (user.sellerProfile.verificationStatus === 'rejected' && !evidence.hasReplacement) {
        return res.status(400).json({ message: 'Upload new required evidence before resubmitting your application.' })
      }
      user.$where = { ...user.$where, updatedAt: user.updatedAt }

      if (user.sellerProfile.verificationStatus !== 'verified') {
        user.sellerProfile.verificationStatus = 'pending'
        user.sellerProfile.submittedAt = new Date()
        user.sellerProfile.reviewedAt = undefined
        user.sellerProfile.verificationNote = ''
        user.sellerProfile.auditTrail.push({
          action: 'seller_submitted',
          note: 'Seller submitted profile and documents for review.',
          actor: user._id
        })
      }
    }

    const updatedUser = await user.save()
    if (hasBrandNameUpdate && requestedBrandName !== previousBrandName) {
      // A seller owns one buyer-facing brand. Keep their existing catalogue searchable under it.
      await Product.updateMany(
        { seller: updatedUser._id },
        { $set: { brand: requestedBrandName } }
      )
    }
    res.json(getAuthPayload(updatedUser))
  } catch (error) {
    if (['DocumentNotFoundError', 'VersionError'].includes(error.name)) {
      return res.status(409).json({ message: 'The application changed. Check the current status and try again.' })
    }
    res.status(500).json({ message: error.message })
  }
})

// UPDATE PROFILE
router.put('/profile', protect, authLimiter, validateUpdateProfile, handleValidationErrors, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)

    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    user.name = req.body.name || user.name
    if (req.body.password) {
      if (!user.password || !(await user.matchPassword(req.body.currentPassword))) {
        return res.status(403).json({ message: 'Current password is incorrect.' })
      }
      user.$where = { ...user.$where, password: user.password }
      user.password = req.body.password
      user.set('passwordReset', undefined)
      user.markModified('passwordReset')
      user.authSessions = []
      user.twoFactor.login = {}
      user.twoFactor.disable = {}
      user.twoFactor.pending = {}
      user.twoFactor.recovery = {}
    }

    const updatedUser = await user.save()
    if (req.body.password) clearAuthCookies(res)
    res.json(getAuthPayload(updatedUser))
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

module.exports = router
