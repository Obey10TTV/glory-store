const express = require('express')
const rateLimit = require('express-rate-limit')
const PageView = require('../models/pageView')
const { isAllowedOrigin } = require('../utils/originPolicy')

const router = express.Router()
const publicPages = new Set(['home', 'catalogue', 'product', 'storefront', 'advertising', 'seller_pricing', 'help'])
const limiter = rateLimit({ windowMs: 5 * 60 * 1000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false })

const requireAnalyticsOrigin = (req, res, next) => {
  if (!isAllowedOrigin(req.get('origin'))) return res.status(403).json({ message: 'This request origin is not allowed.' })
  if (!req.is('application/json')) return res.status(415).json({ message: 'Expected a JSON page view.' })
  return next()
}

router.post('/page-view', requireAnalyticsOrigin, limiter, async (req, res) => {
  const { page } = req.body || {}
  if (!publicPages.has(page)) return res.status(400).json({ message: 'Unknown page category.' })
  const date = new Date().toISOString().slice(0, 10)
  try {
    await PageView.updateOne(
      { _id: `${date}:${page}` },
      { $inc: { count: 1 }, $setOnInsert: { day: new Date(date), page } },
      { upsert: true, setDefaultsOnInsert: false }
    )
    res.sendStatus(204)
  } catch {
    res.status(503).json({ message: 'Page views are temporarily unavailable.' })
  }
})

module.exports = router
