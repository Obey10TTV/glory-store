const test = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const User = require('../models/user')
const paystack = require('../services/paystack')
const { Payment, plans, active, endDate, settleStripe, settlePaystack } = require('../services/storefrontBilling')

test('storefront terms are fixed in each market and calculated in minor units', () => {
  for (const [code, currency] of Object.entries({ GB: 'GBP', US: 'USD', CA: 'CAD', NG: 'NGN' })) {
    const config = plans(code)
    assert.equal(config.currency, currency)
    assert.deepEqual(config.terms.map(t => t.months), [3, 6, 12])
    assert.deepEqual(config.terms.map(t => t.feeMinor), code === 'NG' ? [7500000, 13500000, 24000000] : [10000, 18000, 32000])
  }
})

test('calendar terms clamp month ends and expire at the exact instant', () => {
  const expiry = endDate('2027-11-30T12:00:00Z', 3)
  assert.equal(expiry.toISOString(), '2028-02-29T12:00:00.000Z')
  const profile = { storefrontMarket: 'NG', storefrontExpiresAt: expiry }
  assert.equal(active(profile, 'NG', expiry - 1), true)
  assert.equal(active(profile, 'NG', +expiry), false)
  assert.equal(active(profile, 'CA', expiry - 1), false)
})

test('payment confirmations must match the owner, currency and fee and renew only once', async t => {
  const profile = { storefrontMarket: 'US', storefrontExpiresAt: new Date('2090-01-31T10:00:00Z') }
  const seller = String(new mongoose.Types.ObjectId())
  const payment = { _id: String(new mongoose.Types.ObjectId()), seller, marketCode: 'US', currency: 'USD',
    months: 3, reference: 'checkout', amount: 10000, save() { return this } }
  const checkout = { id: 'checkout', payment_status: 'paid', mode: 'payment', payment_intent: 'intent',
    amount_total: 10000, amount_subtotal: 10000, currency: 'usd',
    metadata: { purpose: 'storefront', paymentId: payment._id, userId: seller } }
  t.mock.method(Payment, 'findOne', async () => payment)
  t.mock.method(Payment, 'findById', () => ({ session: () => payment }))
  t.mock.method(User, 'findOne', () => ({ session: () => ({ _id: seller, sellerProfile: profile }) }))
  t.mock.method(mongoose, 'startSession', async () => ({ withTransaction: fn => fn(), endSession() {} }))
  let writes = 0
  t.mock.method(User, 'updateOne', async () => { writes++ })
  assert.equal(await settleStripe({ ...checkout, amount_subtotal: 1 }), null)
  assert.equal(await settleStripe({ ...checkout, currency: 'gbp' }), null)
  assert.equal(await settleStripe(checkout, 'other'), null)
  assert.equal((await settleStripe(checkout)).endsAt.toISOString(), '2090-04-30T10:00:00.000Z')
  await settleStripe(checkout, seller)
  assert.equal(writes, 1)
  const reference = paystack.reference('storefront')
  assert.ok(paystack.validReference(reference))
  Object.assign(payment, { marketCode: 'NG', reference, amount: 7500000, paidAt: null })
  const result = { id: 11, status: 'success', reference, amount: 1, currency: 'NGN', domain: process.env.PAYSTACK_MODE }
  t.mock.method(paystack, 'verify', async () => result)
  assert.equal(await settlePaystack(reference), null)
  result.amount = 7500000
  await settlePaystack(reference, seller)
  await settlePaystack(reference)
  assert.equal(writes, 2)
})
