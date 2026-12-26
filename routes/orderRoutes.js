const express = require('express')
const mongoose = require('mongoose')
const router = express.Router()
const Order = require('../models/order')
const { protect, admin, hasAdminAccess } = require('../middleware/auth')
const { validateOrder, handleValidationErrors, paymentLimiter } = require('../middleware/security')
const {
  aggregateOrderStatus,
  assertOrderPaymentAllowed,
  calculateTotals,
  calculateSellerAllocations,
  getCheckoutQuote,
  markOrderPaid,
  releaseOrderInventory,
  reserveOrderItems,
  toPence
} = require('../services/orderService')
const { getMarketplaceConfig } = require('../services/marketplaceService')
const { sendOrderStatusEmail } = require('../utils/email')

const canViewOrder = (order, req) => {
  const { user } = req
  const buyerId = order.buyer?._id || order.buyer
  const isOrderSeller = order.orderItems?.some(
    (item) => (item.seller?._id || item.seller)?.toString() === user._id.toString()
  )
  return hasAdminAccess(req) || buyerId?.toString() === user._id.toString() || isOrderSeller
}

const orderForUser = (order, req) => {
  const { user } = req
  const value = order.toObject ? order.toObject() : order
  const buyerId = value.buyer?._id || value.buyer
  const isBuyer = buyerId?.toString() === user._id.toString()

  delete value.paystackSubaccount
  delete value.paymentSourceId
  delete value.transferGroup

  if (!hasAdminAccess(req)) {
    delete value.processorFeePence
    delete value.platformNetPence
  }

  if (!hasAdminAccess(req) && isBuyer) {
    delete value.sellerAllocations
    delete value.platformFeeTotalPence
  }

  if (!hasAdminAccess(req) && !isBuyer) {
    value.orderItems = (value.orderItems || []).filter(
      item => String(item.seller?._id || item.seller) === String(user._id)
    )
    value.sellerAllocations = (value.sellerAllocations || []).filter(
      allocation => String(allocation.seller?._id || allocation.seller) === String(user._id)
    )
    value.platformFeeTotalPence = value.sellerAllocations.reduce(
      (sum, allocation) => sum + Number(allocation.platformFeePence || 0),
      0
    )
  }

  if (!hasAdminAccess(req)) {
    value.supportNotes = (value.supportNotes || []).filter(note => note.visibility !== 'admin' && (note.authorRole === 'admin' || note.authorRole === (isBuyer ? 'buyer' : 'seller')))
    if (!isBuyer) {
      delete value.buyer
      if (value.shippingAddress) {
        const { fullName, address, city, state, postalCode, country } = value.shippingAddress
        value.shippingAddress = { fullName, address, city, state, postalCode, country }
      }
      value.supportNotes = value.supportNotes.filter(note => note.authorRole === 'admin' || String(note.author) === String(user._id))
      delete value.cancellationReason
      delete value.dispute
      delete value.paymentResult
      delete value.paymentReference
    }
  }
  return value
}

const handleError = (res, error) => {
  res.status(error.statusCode || 500).json({
    message: error.statusCode ? error.message : 'Unable to complete the order request'
  })
}

const requireDirectCheckout = (req, res, next) => {
  if (req.body.paymentMethod === 'Paystack' || req.body.marketCode === 'NG') {
    return res.status(400).json({ message: 'Use Nigerian checkout for Paystack orders.' })
  }
  const marketCode = req.body.marketCode || 'GB'
  if (!['GB', 'US', 'CA'].includes(marketCode) || !getMarketplaceConfig(marketCode).directCheckoutEnabled) {
    return res.status(410).json({
      message: 'Online payments are currently unavailable on Glory.'
    })
  }
  if (req.body.shippingAddress?.country !== getMarketplaceConfig(marketCode).marketName || (req.body.paymentMethod && req.body.paymentMethod !== 'Stripe')) {
    return res.status(400).json({ message: 'Use card checkout and a delivery address in the selected country.' })
  }
  req.checkoutMarket = marketCode
  next()
}

router.post('/checkout-options', protect, requireDirectCheckout, paymentLimiter, async (req, res) => {
  try {
    const country = String(req.body?.shippingAddress?.country || 'United Kingdom')
      .trim()
      .slice(0, 80)
    const quote = await getCheckoutQuote(req.body?.orderItems, country, req.checkoutMarket)
    res.json(quote)
  } catch (error) {
    handleError(res, error)
  }
})

// CREATE ORDER WITH ATOMIC STOCK RESERVATION
router.post('/', protect, requireDirectCheckout, validateOrder, handleValidationErrors, async (req, res) => {
  const idempotencyKey = String(req.get('idempotency-key') || '').trim()
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) {
    return res.status(400).json({ message: 'A valid idempotency key is required' })
  }

  const existing = await Order.findOne({ buyer: req.user._id, idempotencyKey })
  if (existing) {
    if (existing.marketCode !== req.checkoutMarket) return res.status(409).json({ message: 'Start a new checkout for this country.' })
    return res.json(orderForUser(existing, req))
  }

  const session = await mongoose.startSession()
  let createdOrder
  try {
    await session.withTransaction(async () => {
      const verifiedItems = await reserveOrderItems(req.body.orderItems, session, false, req.checkoutMarket)
      if (verifiedItems.some(item => String(item.seller) === String(req.user._id))) throw Object.assign(new Error('You cannot buy your own listings.'), { statusCode: 409 })
      const totals = calculateTotals(verifiedItems, req.body.shippingAddress.country)
      const methodCode = await assertOrderPaymentAllowed(
        verifiedItems,
        req.body.paymentMethod,
        session,
        req.checkoutMarket
      )
      const marketplace = getMarketplaceConfig(req.checkoutMarket)
      if (req.body.totalPrice !== totals.totalPrice) throw Object.assign(new Error('The order total changed. Review the updated price before paying.'), { statusCode: 409 })
      const sellerAllocations = calculateSellerAllocations(
        verifiedItems,
        totals.shippingPrice,
        marketplace.platformCommissionBps,
        methodCode
      )
      const [order] = await Order.create([{
        buyer: req.user._id,
        orderItems: verifiedItems,
        idempotencyKey,
        shippingAddress: req.body.shippingAddress,
        paymentMethod: req.body.paymentMethod,
        ...totals,
        marketCode: marketplace.marketCode,
        currency: marketplace.currency,
        itemsPricePence: toPence(totals.itemsPrice),
        shippingPricePence: toPence(totals.shippingPrice),
        totalPricePence: toPence(totals.totalPrice),
        platformFeeTotalPence: sellerAllocations.reduce(
          (sum, allocation) => sum + allocation.platformFeePence,
          0
        ),
        sellerAllocations,
        status: req.body.paymentMethod === 'PayOnDelivery' ? 'Processing' : 'Pending',
        stockReserved: true,
        reservationExpiresAt: req.body.paymentMethod === 'Stripe'
          ? new Date(Date.now() + 30 * 60 * 1000)
          : undefined
      }], { session })
      createdOrder = order
    })
    res.status(201).json(orderForUser(createdOrder, req))
  } catch (error) {
    if (error.code === 11000) {
      const duplicate = await Order.findOne({ buyer: req.user._id, idempotencyKey })
      if (duplicate) return res.json(orderForUser(duplicate, req))
    }
    handleError(res, error)
  } finally {
    await session.endSession()
  }
})

router.get('/myorders', protect, async (req, res) => {
  try {
    const orders = await Order.find({ buyer: req.user._id })
      .sort({ createdAt: -1 })
    res.json(orders.map(order => orderForUser(order, req)))
  } catch (error) {
    handleError(res, error)
  }
})

router.get('/seller', protect, async (req, res) => {
  try {
    if (!req.user.isSeller && !hasAdminAccess(req)) {
      return res.status(403).json({ message: 'Not authorized as seller' })
    }
    const query = hasAdminAccess(req) ? {} : { 'orderItems.seller': req.user._id, $or: [{ marketCode: { $ne: 'NG' } }, { isPaid: true }] }
    const orders = await Order.find(query)
      .populate('buyer', hasAdminAccess(req) ? 'name email' : '_id')
      .sort({ createdAt: -1 })
    res.json(orders.map(order => orderForUser(order, req)))
  } catch (error) {
    handleError(res, error)
  }
})

router.put('/:id/fulfillment', protect, async (req, res) => {
  try {
    if (!req.user.isSeller && !hasAdminAccess(req)) {
      return res.status(403).json({ message: 'Not authorized as seller' })
    }
    const { itemId, status, trackingNumber = '' } = req.body
    if (!['Shipped', 'Delivered'].includes(status)) {
      return res.status(400).json({ message: 'Invalid fulfilment status' })
    }
    if (status === 'Shipped' && (typeof trackingNumber !== 'string' || !/^[a-zA-Z0-9-]{3,64}$/.test(trackingNumber.trim()))) {
      return res.status(400).json({ message: 'Use a tracking number of 3–64 letters, digits or hyphens.' })
    }

    const order = await Order.findById(req.params.id).populate('buyer', 'name email')
    if (!order) return res.status(404).json({ message: 'Order not found' })
    if (!order.isPaid && order.paymentMethod !== 'PayOnDelivery') {
      return res.status(400).json({ message: 'Payment must be confirmed before fulfilment' })
    }
    if (['Cancelled', 'CancellationRequested'].includes(order.status)) {
      return res.status(400).json({ message: 'This order cannot be fulfilled while cancellation is active' })
    }

    const item = order.orderItems.id(itemId)
    if (!item) return res.status(404).json({ message: 'Order item not found' })
    if (!hasAdminAccess(req) && item.seller.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Not authorized to update this item' })
    }

    if (['Stripe', 'Paystack'].includes(order.paymentMethod) && (status !== 'Shipped' || item.fulfillmentStatus !== 'Processing' || order.refundStatus !== 'None')) {
      return res.status(409).json({ message: 'Only dispatch an eligible order once. Buyers confirm delivery.' })
    }
    item.fulfillmentStatus = status
    if (status === 'Shipped') {
      item.trackingNumber = String(trackingNumber).trim()
      item.shippedAt = new Date()
    } else {
      item.deliveredAt = new Date()
    }
    aggregateOrderStatus(order)
    await order.save()
    await sendOrderStatusEmail({ order, status, trackingNumber: item.trackingNumber })
    res.json(orderForUser(order, req))
  } catch (error) {
    handleError(res, error)
  }
})

router.put('/:id/received', protect, async (req, res) => {
  if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(400).json({ message: 'Invalid order.' })
  const order = await Order.findOne({ _id: req.params.id, buyer: req.user._id, paymentMethod: { $in: ['Stripe', 'Paystack'] }, isPaid: true, status: 'Shipped', refundStatus: 'None' })
  if (!order || order.orderItems.some(item => item.fulfillmentStatus !== 'Shipped')) {
    return res.status(409).json({ message: 'This order is not ready for delivery confirmation.' })
  }
  for (const item of order.orderItems) {
    item.fulfillmentStatus = 'Delivered'
    item.deliveredAt = new Date()
  }
  aggregateOrderStatus(order)
  await order.save()
  res.json(orderForUser(order, req))
})

router.put('/:id/cancel', protect, async (req, res) => {
  const session = await mongoose.startSession()
  try {
    let updatedOrder
    await session.withTransaction(async () => {
      const order = await Order.findById(req.params.id).session(session)
      if (!order) throw Object.assign(new Error('Order not found'), { statusCode: 404 })
      const buyerId = order.buyer?._id || order.buyer
      if (!hasAdminAccess(req) && buyerId.toString() !== req.user._id.toString()) {
        throw Object.assign(new Error('Not authorized to cancel this order'), { statusCode: 403 })
      }
      if (['Shipped', 'Delivered', 'Cancelled'].includes(order.status)) {
        throw Object.assign(new Error('This order can no longer be cancelled online'), { statusCode: 400 })
      }

      order.cancellationReason = String(req.body.reason || '').trim().slice(0, 500)
      if (order.isPaid) {
        order.status = 'CancellationRequested'
        order.cancellationRequestedAt = new Date()
        order.refundStatus = 'Requested'
      } else {
        await releaseOrderInventory(order, session)
        order.status = 'Cancelled'
        order.cancelledAt = new Date()
        order.orderItems.forEach((item) => { item.fulfillmentStatus = 'Cancelled' })
      }
      updatedOrder = await order.save({ session })
    })
    res.json(orderForUser(updatedOrder, req))
  } catch (error) {
    handleError(res, error)
  } finally {
    await session.endSession()
  }
})

router.post('/:id/dispute', protect, async (req, res) => {
  try {
    const type = String(req.body.type || '')
    const message = String(req.body.message || '').trim()
    const allowedTypes = ['damaged', 'missing', 'wrong_item', 'not_as_described', 'other']
    if (!allowedTypes.includes(type)) {
      return res.status(400).json({ message: 'Choose a valid issue type' })
    }
    if (message.length < 10 || message.length > 1000) {
      return res.status(400).json({ message: 'Describe the issue in 10 to 1000 characters' })
    }

    const order = await Order.findById(req.params.id)
    if (!order) return res.status(404).json({ message: 'Order not found' })
    if (order.buyer.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Only the buyer can open an order dispute' })
    }
    if (['Cancelled', 'CancellationRequested'].includes(order.status)) {
      return res.status(400).json({ message: 'This order is already in a cancellation workflow' })
    }
    if (!order.isPaid && order.paymentMethod !== 'PayOnDelivery') {
      return res.status(400).json({ message: 'Payment must be confirmed before opening a dispute' })
    }
    if (order.dispute?.status && !['Resolved', 'Closed'].includes(order.dispute.status)) {
      return res.status(409).json({ message: 'An active dispute already exists for this order' })
    }

    order.dispute = { type, message, status: 'Open', openedAt: new Date() }
    order.supportNotes.push({
      author: req.user._id,
      authorRole: 'buyer',
      message,
      visibility: 'participants'
    })
    await order.save()
    await sendOrderStatusEmail({ order: await order.populate('buyer', 'name email'), status: 'Issue received' })
    res.status(201).json(orderForUser(order, req))
  } catch (error) {
    handleError(res, error)
  }
})

router.post('/:id/support-notes', protect, async (req, res) => {
  try {
    const message = String(req.body.message || '').trim()
    if (message.length < 2 || message.length > 1000) {
      return res.status(400).json({ message: 'Message must be between 2 and 1000 characters' })
    }
    const order = await Order.findById(req.params.id)
    if (!order) return res.status(404).json({ message: 'Order not found' })
    if (!canViewOrder(order, req)) {
      return res.status(403).json({ message: 'Not authorized to discuss this order' })
    }
    const buyerId = order.buyer?._id || order.buyer
    const authorRole = hasAdminAccess(req)
      ? 'admin'
      : buyerId.toString() === req.user._id.toString() ? 'buyer' : 'seller'
    order.supportNotes.push({
      author: req.user._id,
      authorRole,
      message,
      visibility: 'participants'
    })
    await order.save()
    res.status(201).json(orderForUser(order, req))
  } catch (error) {
    handleError(res, error)
  }
})

router.get('/:id', protect, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id).populate('buyer', 'name email')
    if (!order) return res.status(404).json({ message: 'Order not found' })
    if (!canViewOrder(order, req) || (order.marketCode === 'NG' && !order.isPaid && !hasAdminAccess(req) && String(order.buyer._id) !== String(req.user._id))) {
      return res.status(403).json({ message: 'Not authorized to view this order' })
    }
    res.json(orderForUser(order, req))
  } catch (error) {
    handleError(res, error)
  }
})

router.put('/:id/pay', protect, admin, requireDirectCheckout, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
    if (!order) return res.status(404).json({ message: 'Order not found' })
    markOrderPaid(order, {
      id: req.body.id,
      status: req.body.status,
      reference: req.body.reference,
      paidAt: req.body.update_time
    })
    await order.save()
    res.json(order)
  } catch (error) {
    handleError(res, error)
  }
})

router.get('/', protect, admin, async (req, res) => {
  try {
    const orders = await Order.find({}).populate('buyer', 'name email').sort({ createdAt: -1 })
    res.json(orders)
  } catch (error) {
    handleError(res, error)
  }
})

module.exports = router
