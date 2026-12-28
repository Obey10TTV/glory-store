const mongoose = require('mongoose')
const Order = require('../models/order')
const Promotion = require('../models/promotion')
const User = require('../models/user')
const Product = require('../models/product')
const paystack = require('./paystack')
const { getMarketplaceConfig } = require('./marketplaceService')
const { calculateSellerAllocations, markOrderPaid, releaseOrderInventory, toPence } = require('./orderService')

const fail = (message, statusCode = 409) => { throw Object.assign(new Error(message), { statusCode }) }

const getQuote = async (items, buyer, session) => {
  const seller = String(items[0]?.seller)
  if (!items.length || items.some(item => String(item.seller) !== seller) || seller === String(buyer)) {
    fail('Check out with one seller at a time. You cannot buy your own listings.')
  }
  const eligible = await User.exists({
    _id: seller, isSeller: true, 'sellerProfile.marketCode': 'NG',
    'sellerProfile.verificationStatus': 'verified', 'twoFactor.enabled': true
  }).session(session || null)
  const subaccount = process.env['NG_PAYSTACK_SUBACCOUNT_' + seller.toUpperCase()]
  if (!eligible || !/^ACCT_[a-zA-Z0-9]+$/.test(subaccount || '')) fail('This seller is not ready to take payments yet.')
  const amount = items.reduce((sum, item) => sum + toPence(item.price) * item.quantity, 0)
  if (!Number.isSafeInteger(amount) || amount < 100 || amount > 1000000000) fail('Check the basket amount.')
  const itemsPrice = amount / 100
  const sellerAllocations = calculateSellerAllocations(items, 0, getMarketplaceConfig('NG').platformCommissionBps, 'card')
  return { itemsPrice, shippingPrice: 0, totalPrice: itemsPrice, sellerAllocations, subaccount }
}

const settle = async (ref, owner) => {
  if (!paystack.validReference(ref)) fail('Invalid payment reference.', 400)
  const ad = ref.startsWith('glory-ng-ad-')
  const Model = ad ? Promotion : Order
  const filter = { marketCode: 'NG', currency: 'NGN', paymentReference: ref,
    ...(ad ? { paymentProvider: 'paystack' } : { paymentMethod: 'Paystack' }),
    ...(owner && (ad ? { seller: owner } : { buyer: owner })) }
  const record = await Model.findOne(filter)
  if (!record) fail('Payment reference unavailable.', 404)
  if (ad ? ['active', 'scheduled', 'expired'].includes(record.status) : record.isPaid) return record
  const data = await paystack.verify(ref)
  if (data.status !== 'success') return record
  if (!paystack.confirmed(data, ref, ad ? record.amountPence : record.totalPricePence)) {
    fail('Payment details require manual review.')
  }
  const now = new Date()
  if (ad) {
    const listing = await Product.exists({
      _id: record.listing, seller: record.seller, marketCode: 'NG', currency: 'NGN',
      ...(record.placement === 'fragrance_featured' && { category: 'Fragrance' }),
      approvalStatus: 'approved', countInStock: { $gt: 0 }, planVisibilityStatus: { $ne: 'paused' }
    })
    const approved = record.creativeType === 'listing' || record.creativeReviewStatus === 'approved'
    if (!listing || !approved || record.status !== 'pending_payment' || record.startsAt <= now) {
      fail('Payment needs a refund review. Contact Glory support with the reference.')
    }
    const updated = await Promotion.findOneAndUpdate({ ...filter, status: 'pending_payment', startsAt: { $gt: now } },
      { $set: { status: 'scheduled', paymentIntentId: String(data.id) } }, { new: true })
    if (updated) return updated
    const existing = await Promotion.findOne({ ...filter, status: { $in: ['scheduled', 'active'] } })
    if (existing) return existing
  } else if (record.status === 'Pending' && record.stockReserved && record.reservationExpiresAt > now) {
    markOrderPaid(record, { id: String(data.id), reference: ref, status: 'success', paidAt: data.paid_at })
    record.sellerAllocations[0].payoutStatus = 'processing'
    await record.save()
    return record
  }
  fail('Payment requires reconciliation. Contact Glory support with the reference.')
}

const releaseOrder = async id => {
  const session = await mongoose.startSession()
  try {
    await session.withTransaction(async () => {
      const order = await Order.findOne({ _id: id, marketCode: 'NG', status: 'Pending', isPaid: false }).session(session)
      if (!order) return
      await releaseOrderInventory(order, session)
      order.status = 'Cancelled'
      order.cancelledAt = new Date()
      await order.save({ session })
    })
  } finally {
    await session.endSession()
  }
}

module.exports = { fail, getQuote, settle, releaseOrder }
