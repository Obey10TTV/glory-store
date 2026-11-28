const express = require('express')
const { protect } = require('../middleware/auth')
const { skinGuideLimiter } = require('../middleware/security')
const { recordAudit } = require('../utils/audit')
const { consumeSkinGuideQuota, getSkinGuideUsage } = require('../services/skinGuideQuotaService')

const router = express.Router()

const cleanPhone = (value = '') => String(value).replace(/\D/g, '')
const getClinicianUrl = () => {
  const phone = cleanPhone(process.env.SKIN_GUIDE_WHATSAPP_PHONE)
  if (!/^\d{7,15}$/.test(phone)) return ''
  const message = encodeURIComponent('Hello, I would like skincare guidance through Glory.')
  return `https://wa.me/${phone}?text=${message}`
}

const requireVerifiedMember = (req, res, next) => {
  if (req.user?.isEmailVerified !== true) {
    return res.status(403).json({ message: 'Verify your email before using Skin Guide.' })
  }
  return next()
}

router.get('/status', protect, requireVerifiedMember, skinGuideLimiter, async (req, res) => {
  try {
    const clinicianAvailable = Boolean(getClinicianUrl())
    const usage = clinicianAvailable ? await getSkinGuideUsage(req.user._id) : null
    res.json({
      name: 'Glory Skin Guide',
      available: false,
      clinicianAvailable,
      usage: {
        messagesRemaining: 0,
        photosRemaining: 0,
        handoffsRemaining: usage ? Math.max(0, usage.limits.dailyHandoffs - usage.handoffsUsed) : 0
      }
    })
  } catch (error) {
    res.status(503).json({ message: 'Skin Guide is unavailable right now.' })
  }
})

router.post('/messages', protect, requireVerifiedMember, skinGuideLimiter, (req, res) => {
  res.status(503).json({ message: 'Glory Skin Guide is not accepting questions yet.' })
})

router.post('/clinician-handoff', protect, requireVerifiedMember, skinGuideLimiter, async (req, res) => {
  if (req.body && Object.keys(req.body).length > 0) {
    return res.status(400).json({ message: 'Clinician hand-off does not accept any submitted details.' })
  }
  const url = getClinicianUrl()
  if (!url) return res.status(503).json({ message: 'Clinician chat is not available yet.' })

  try {
    const quota = await consumeSkinGuideQuota({ userId: req.user._id, kind: 'handoff' })
    if (!quota.allowed) {
      return res.status(429).json({ message: 'You have reached today\'s clinician-chat allowance. Please return tomorrow.' })
    }

    await recordAudit(req, {
      action: 'skin_guide_clinician_handoff',
      entityType: 'skin_guide',
      entityId: String(req.user._id),
      summary: 'Skin Guide clinician hand-off opened without retaining chat content.'
    })

    res.json({ url, remaining: quota.remaining })
  } catch (error) {
    res.status(503).json({ message: 'Clinician chat is unavailable right now.' })
  }
})

module.exports = router
