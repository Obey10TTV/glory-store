const express = require('express')
const mongoose = require('mongoose')
const router = express.Router()
const Order = require('../models/order')
const Promotion = require('../models/promotion')
const Product = require('../models/product')
const { protect, verifiedSeller } = require('../middleware/auth')
const { validateOrder, validatePromotionCheckout, handleValidationErrors } = require('../middleware/security')
const { getMarketplaceConfig, getPromotionPlan, pricePromotionForSeller } = require('../services/marketplaceService')
const { getOpenMarketCodes } = require('../services/regionalOperations')
const { reserveHomepagePromotion, reserveApprovedPromotion } = require('../services/promotionService')
const { previewOrderItems, reserveOrderItems, toPence } = require('../services/orderService')
const { getQuote, settle, fail, releaseOrder } = require('../services/nigeriaCommerce')
const paystack = require('../services/paystack')

const guarded = handler => async (req, res) => {
  try {
    await handler(req, res)
  } catch (error) {
    res.status(error.statusCode || 503).json({ message: error.statusCode ? error.message : 'Payment service unavailable. Check your booking before trying again.' })
  }
}

const requireService = (req, key) => {
  const config = getMarketplaceConfig('NG')
  if (!getOpenMarketCodes().includes('NG') || !config[key]) fail('Nigerian checkout is currently unavailable.', 503)
  if (req.body.marketCode !== 'NG') fail('Choose Nigeria before checking out.', 400)
  return config
}

router.post('/promotions', protect, verifiedSeller, validatePromotionCheckout, handleValidationErrors, guarded(async (req, res) => {
  const config = requireService(req, 'promotionBillingEnabled')
  const { listingId, planCode, promotionId, startDate, termsVersion } = req.body
  const seller = req.user._id
  const plan = getPromotionPlan(planCode, 'NG')
  if (req.user.sellerProfile.marketCode !== 'NG' || !plan || termsVersion !== config.promotionTermsVersion || !startDate) {
    fail('Select a Nigerian campaign, choose a date and accept the current terms.', 400)
  }
  const listing = await Product.exists({
    _id: listingId, seller, marketCode: 'NG', currency: 'NGN', approvalStatus: 'approved',
    ...(plan.placement === 'fragrance_featured' && { category: 'Fragrance' }),
    countInStock: { $gt: 0 }, planVisibilityStatus: { $ne: 'paused' }
  })
  if (!listing) fail('Choose an approved, in-stock Nigerian listing.')
  const existing = await Promotion.exists({
    seller, listing: listingId, marketCode: 'NG', placement: plan.placement,
    status: { $in: ['pending_payment', 'scheduled', 'active'] }, endsAt: { $gt: new Date() }
  })
  if (existing) fail('A booking already exists. Check your campaign status before paying again.')
  const price = pricePromotionForSeller(plan, req.user.sellerProfile)
  const schedule = { startDate, termsVersion, price }
  let booking
  if (plan.requiresCreative || promotionId) {
    const draft = await Promotion.exists({
      _id: promotionId, seller, listing: listingId, marketCode: 'NG', currency: 'NGN',
      paymentProvider: 'paystack', planCode, status: 'approved_for_payment', creativeReviewStatus: 'approved'
    })
    if (!draft) fail('Glory must approve your creative before payment.')
    booking = await reserveApprovedPromotion(draft._id, schedule)
  } else {
    booking = await reserveHomepagePromotion({
      seller, listing: listingId, marketCode: 'NG', currency: 'NGN', paymentProvider: 'paystack',
      planCode, label: plan.label, placement: plan.placement, durationDays: plan.durationDays,
      baseAmountPence: price.baseFeeMinor, discountPence: price.discountMinor, amountPence: price.feeMinor
    }, schedule)
  }
  if (!booking) fail('Choose another available campaign date.')
  const ref = paystack.reference('ad')
  const filter = { _id: booking._id, seller, status: 'pending_payment' }
  try {
    const saved = await Promotion.updateOne(filter, { $set: { paymentReference: ref } })
    if (!saved.modifiedCount) fail('The booking is no longer available.')
    const url = await paystack.initialize({ ref, email: req.user.email, amount: booking.amountPence })
    res.json({ url, sessionId: ref })
  } catch (error) {
    await Promotion.updateOne(filter, {
      $set: { status: booking.creativeReviewStatus === 'approved' ? 'approved_for_payment' : 'failed' },
      $unset: { slotNumber: 1, reservedDays: 1 }
    })
    throw error
  }
}))

router.put('/promotions/:id/cancel', protect, verifiedSeller, guarded(async (req, res) => {
  const filter = {
    _id: req.params.id, seller: req.user._id, marketCode: 'NG', paymentProvider: 'paystack',
    status: { $in: ['pending_review', 'approved_for_payment', 'pending_payment'] }
  }
  const campaign = await Promotion.findOne(filter).select('+paymentReference')
  if (!campaign) fail('For a paid campaign, contact Glory support.')
  if (campaign.status === 'pending_payment') {
    if (!campaign.paymentReference) fail('Please wait for the payment session to finish loading.')
    const payment = await settle(campaign.paymentReference, req.user._id)
    if (payment.status !== 'pending_payment') fail('Payment confirmed. Contact Glory support to request cancellation.')
  }
  const booking = await Promotion.findOneAndUpdate({ ...filter, status: campaign.status }, { $set: { status: 'cancelled' }, $unset: { slotNumber: 1, reservedDays: 1 } })
  if (!booking) fail('For a paid campaign, contact Glory support.')
  res.json({ status: 'cancelled' })
}))

router.post('/quote', protect, guarded(async (req, res) => {
  requireService(req, 'directCheckoutEnabled')
  if (!Array.isArray(req.body.orderItems) || req.body.orderItems.length > 30) fail('Check your basket.', 400)
  if (req.body.orderItems.some(item => !mongoose.isObjectIdOrHexString(item?.product) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 50)) fail('Check your basket.', 400)
  const items = await previewOrderItems(req.body.orderItems, true)
  const quote = await getQuote(items, req.user._id)
  res.json({ currency: 'NGN', marketCode: 'NG', itemsPrice: quote.itemsPrice, totalPrice: quote.totalPrice, shippingPrice: 0, compatibleMethods: ['card'] })
}))

router.post('/orders', protect, validateOrder, handleValidationErrors, guarded(async (req, res) => {
  requireService(req, 'directCheckoutEnabled')
  const { orderItems, shippingAddress, paymentMethod, totalPrice } = req.body
  const buyer = req.user._id
  const idempotencyKey = req.get('idempotency-key')
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(idempotencyKey || '') || paymentMethod !== 'Paystack'
    || shippingAddress.country !== 'Nigeria' || orderItems.length > 30 || orderItems.some(item => item.quantity > 50)) {
    fail('Check your Nigerian delivery details and basket.', 400)
  }
  const ref = paystack.reference('order')
  const session = await mongoose.startSession()
  let order
  try {
    await session.withTransaction(async () => {
      const existing = await Order.exists({ buyer, idempotencyKey }).session(session)
      if (existing) fail('This checkout was already submitted. Check My Orders before trying again.')
      const items = await reserveOrderItems(orderItems, session, true)
      const quote = await getQuote(items, buyer, session)
      if (totalPrice !== quote.totalPrice) fail('The price changed. Refresh your basket before paying.')
      const amount = toPence(quote.totalPrice)
      const [created] = await Order.create([{
        buyer, orderItems: items, idempotencyKey, shippingAddress, paymentMethod, marketCode: 'NG', currency: 'NGN',
        itemsPrice: quote.itemsPrice, totalPrice: quote.totalPrice, itemsPricePence: amount, totalPricePence: amount,
        platformFeeTotalPence: quote.sellerAllocations[0].platformFeePence, sellerAllocations: quote.sellerAllocations,
        paystackSubaccount: quote.subaccount, paymentReference: ref, stockReserved: true,
        reservationExpiresAt: new Date(Date.now() + 30 * 60000)
      }], { session })
      order = created
    })
  } finally {
    await session.endSession()
  }
  try {
    const url = await paystack.initialize({
      ref, amount: order.totalPricePence, email: req.user.email,
      split: { subaccount: order.paystackSubaccount, transaction_charge: order.platformFeeTotalPence, bearer: 'account' }
    })
    res.json({ url })
  } catch (error) {
    await releaseOrder(order._id)
    throw error
  }
}))

router.post('/verify/:reference', protect, guarded(async (req, res) => {
  const record = await settle(req.params.reference, req.user._id)
  res.json({ promotionStatus: record.status, paid: Boolean(record.isPaid), orderId: record.isPaid ? record._id : undefined })
}))

const webhook = guarded(async (req, res) => {
  if (!paystack.signed(req.body, req.get('x-paystack-signature'), req.get('paystack-signature'))) return res.sendStatus(401)
  const event = JSON.parse(req.body.toString())
  if (event.event === 'charge.success' && paystack.validReference(event.data?.reference)) {
    if (event.data.reference.startsWith('glory-ng-storefront-')) {
      if (!await require('../services/storefrontBilling').settlePaystack(event.data.reference)) return res.sendStatus(503)
    } else await settle(event.data.reference)
  }
  res.sendStatus(200)
})

module.exports = { router, webhook }
