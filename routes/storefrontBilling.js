const express = require('express')
const Stripe = require('stripe')
const { randomUUID } = require('node:crypto')
const { protect, verifiedSeller } = require('../middleware/auth')
const { getOpenMarketCodes } = require('../services/regionalOperations')
const { getAppOrigin } = require('../utils/originPolicy')
const paystack = require('../services/paystack')
const { Payment, plans, settleStripe, settlePaystack } = require('../services/storefrontBilling')
const router = express.Router()

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null
const guard = handler => async (req, res) => {
  try {
    await handler(req, res)
  } catch {
    res.status(503).json({ message: 'Storefront payment could not be confirmed. Check your payment status before paying again.' })
  }
}

router.post('/checkout', protect, verifiedSeller, guard(async (req, res) => {
  const { marketCode, storeName } = req.user.sellerProfile || {}
  const { terms, enabled, currency } = plans(marketCode)
  if (!req.user.isSeller || !req.user.twoFactor?.enabled || !req.authSession?.mfaVerified
    || req.user.isEmailVerified !== true || req.user.sellerProfile.verificationStatus !== 'verified') {
    return res.status(403).json({ message: 'Verify your seller account and sign in with two-factor authentication.' })
  }
  if (!enabled || !['GB', 'CA', 'US', 'NG'].includes(marketCode) || !getOpenMarketCodes().includes(marketCode)) return res.status(503).json({ message: 'Storefront payments are unavailable in this market.' })
  const term = terms.find(item => item.months === req.body.months)
  if (!term || marketCode !== req.body.marketCode || !storeName) return res.status(400).json({ message: 'Save your store name and choose a valid term in your market.' })
  const seller = req.user._id
  const payment = await Payment.create({
    seller, marketCode, currency, months: term.months, amount: term.feeMinor,
    reference: marketCode === 'NG' ? paystack.reference('storefront') : 'pending-' + randomUUID()
  })
  if (marketCode === 'NG') {
    const url = await paystack.initialize({ ref: payment.reference, email: req.user.email, amount: payment.amount })
    return res.json({ url, reference: payment.reference })
  }
  const builder = getAppOrigin() + '/seller/storefront-builder'
  const checkout = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer_email: req.user.email,
    payment_method_types: ['card'],
    success_url: builder + '?storefrontPayment={CHECKOUT_SESSION_ID}',
    cancel_url: builder + '?storefrontCancelled=1',
    metadata: { purpose: 'storefront', paymentId: String(payment._id), userId: String(seller) },
    line_items: [{
      quantity: 1,
      price_data: {
        currency: currency.toLowerCase(), unit_amount: payment.amount,
        product_data: { name: 'Glory storefront · ' + term.months + ' months' }
      }
    }]
  }, { idempotencyKey: 'glory-storefront-' + payment._id })
  payment.reference = checkout.id
  await payment.save()
  return res.json({ url: checkout.url, reference: checkout.id })
}))

router.post('/verify', protect, guard(async (req, res) => {
  const { reference } = req.body
  const seller = req.user._id
  if (typeof reference !== 'string' || !/^(cs_(live|test)_[a-zA-Z0-9]{1,160}|glory-ng-storefront-[0-9a-f-]{36})$/.test(reference)) {
    return res.status(400).json({ message: 'Invalid storefront payment reference.' })
  }
  const payment = await Payment.findOne({ seller, reference })
  if (!payment) return res.status(404).json({ message: 'Storefront payment not found.' })
  const confirmed = payment.paidAt ? payment : payment.marketCode === 'NG'
    ? await settlePaystack(reference, seller)
    : await settleStripe(await stripe.checkout.sessions.retrieve(reference), seller)
  if (!confirmed) return res.status(409).json({ message: 'Payment is not confirmed yet. Check again before paying.' })
  res.json({ paid: true, endsAt: confirmed.endsAt })
}))

module.exports = router
