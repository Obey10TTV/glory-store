const mongoose = require('mongoose')
const User = require('../models/user')
const paystack = require('./paystack')
const { getMarketplaceConfig } = require('./marketplaceService')

const schema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, required: true },
  marketCode: String,
  currency: String,
  months: Number,
  amount: Number,
  reference: { type: String, unique: true },
  paidAt: Date,
  endsAt: Date,
  providerId: String
}, { timestamps: true })
const Payment = mongoose.model('StorefrontPayment', schema)

function plans(marketCode) {
  const { currency, billingProvider, billingEnabled } = getMarketplaceConfig(marketCode)
  const enabled = billingEnabled && (billingProvider === 'paystack' || Boolean(process.env.STRIPE_WEBHOOK_SECRET))
  const prices = marketCode === 'NG' ? [75000, 135000, 240000] : [100, 180, 320]
  return {
    enabled, currency, billingProvider,
    terms: [3, 6, 12].map((months, i) => ({ months, feeMinor: prices[i] * 100 }))
  }
}

function active(profile, marketCode, now = Date.now()) {
  return profile?.storefrontMarket === marketCode && Date.parse(profile.storefrontExpiresAt) > now
}

function endDate(start, months) {
  const date = new Date(start)
  const day = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() + months)
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(day, last))
  return date
}

async function credit(payment, providerId) {
  if (payment.paidAt) return payment
  const session = await mongoose.startSession()
  try {
    return await session.withTransaction(async () => {
      const record = await Payment.findById(payment._id).session(session)
      if (record.paidAt) return record
      const user = await User.findOne({ _id: record.seller, 'sellerProfile.marketCode': record.marketCode }).session(session)
      if (!user) throw Error('Storefront market changed')
      const now = new Date()
      const profile = user.sellerProfile
      const start = active(profile, record.marketCode, now.getTime()) ? profile.storefrontExpiresAt : now
      record.paidAt = now
      record.providerId = String(providerId)
      record.endsAt = endDate(start, record.months)
      await User.updateOne({ _id: user._id }, { $set: {
        'sellerProfile.storefrontMarket': record.marketCode,
        'sellerProfile.storefrontExpiresAt': record.endsAt
      } }, { session })
      return record.save({ session })
    })
  } finally {
    await session.endSession()
  }
}

async function settleStripe(checkout, seller) {
  const metadata = checkout.metadata || {}
  if (checkout.payment_status !== 'paid' || checkout.mode !== 'payment' || metadata.purpose !== 'storefront'
    || !checkout.payment_intent || !mongoose.isValidObjectId(metadata.paymentId)) return null
  const payment = await Payment.findOne({ _id: metadata.paymentId, reference: checkout.id })
  if (!payment || payment.marketCode === 'NG' || String(payment.seller) !== metadata.userId
    || (seller && String(payment.seller) !== String(seller)) || payment.currency.toLowerCase() !== checkout.currency
    || payment.amount !== checkout.amount_subtotal || payment.amount !== checkout.amount_total) return null
  return credit(payment, checkout.payment_intent)
}

async function settlePaystack(reference, seller) {
  const payment = await Payment.findOne({ reference, marketCode: 'NG' })
  if (!payment || (seller && String(payment.seller) !== String(seller))) return null
  if (payment.paidAt) return payment
  const data = await paystack.verify(reference)
  if (!paystack.confirmed(data, reference, payment.amount)) return null
  return credit(payment, data.id)
}

module.exports = { Payment, plans, active, endDate, settleStripe, settlePaystack }
