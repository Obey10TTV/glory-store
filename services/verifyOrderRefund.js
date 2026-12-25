const Stripe = require('stripe')
const paystack = require('./paystack')

const verifyOrderRefund = async (order, reference, amount, stripe) => {
  const minor = Math.round(amount * 100)
  if (!order.isPaid || !Number.isSafeInteger(minor) || minor <= 0 || minor / 100 !== amount) return false
  if (order.refunds.some(entry => entry.providerReference === reference)) return false
  if (order.marketCode === 'NG') {
    return order.paymentMethod === 'Paystack' && paystack.verifyRefund(order, reference, minor)
  }
  if (order.paymentMethod !== 'Stripe' || !/^re_[a-zA-Z0-9]+$/.test(reference)) return false
  const intent = order.paymentResult?.id
  if (!intent?.startsWith('pi_') || (!stripe && !process.env.STRIPE_SECRET_KEY)) return false
  const client = stripe || new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 5000, maxNetworkRetries: 0 })
  try {
    const refund = await client.refunds.retrieve(reference)
    return refund.id === reference && refund.status === 'succeeded' && refund.payment_intent === intent
      && refund.currency === order.currency.toLowerCase() && refund.amount === minor
  } catch {
    return false
  }
}

module.exports = verifyOrderRefund
