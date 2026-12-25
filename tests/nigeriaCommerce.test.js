const test = require('node:test')
const assert = require('node:assert/strict')
const { createHmac } = require('node:crypto')
const { getMarketplaceConfig } = require('../services/marketplaceService')
const paystack = require('../services/paystack')
const { getQuote, settle } = require('../services/nigeriaCommerce')
const Promotion = require('../models/promotion')
const Order = require('../models/order')
const Product = require('../models/product')
const User = require('../models/user')
const { router, webhook } = require('../routes/nigeriaCommerceRoutes')

const seller = '605bcca50301b661a8a5d930'
const listingId = '605bcca50301b661a8a5d961'
const buyer = '605bcca50301b661a8a5d998'
const setup = t => {
  const config = {
    NODE_ENV: 'test', NG_ADS_ENABLED: 'true', NG_CHECKOUT_ENABLED: 'true',
    PAYSTACK_WEBHOOK_SECRET: undefined, PAYSTACK_MODE: 'test', PAYSTACK_SECRET_KEY: 'sk_test_fixture', NG_COMMISSION_BPS: '500',
    ['NG_PAYSTACK_SUBACCOUNT_' + seller.toUpperCase()]: 'ACCT_fixture'
  }
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
}

const call = async (handler, req) => {
  const res = {
    code: 200,
    status(code) { this.code = code; return this },
    sendStatus(code) { this.code = code },
    json(data) { this.data = data }
  }
  await handler(req, res)
  return res
}
const handler = path => router.stack.find(layer => layer.route.path === path).route.stack.at(-1).handle

test('test keys cannot enable production, and bookings and orders have independent switches', t => {
  setup(t)
  assert.equal(getMarketplaceConfig('NG').promotionBillingEnabled, true)
  assert.equal(getMarketplaceConfig('NG').directCheckoutEnabled, true)
  process.env.NG_ADS_ENABLED = 'false'
  assert.equal(getMarketplaceConfig('NG').promotionBillingEnabled, false)
  assert.equal(getMarketplaceConfig('NG').directCheckoutEnabled, true)
  process.env.NODE_ENV = 'production'
  assert.equal(getMarketplaceConfig('NG').directCheckoutEnabled, false)
})

test('one verified seller gets the correct naira share, with no self-purchases or mixed baskets', async t => {
  setup(t)
  t.mock.method(User, 'exists', () => ({ session: async () => true }))
  const item = { seller, price: 10000, quantity: 2 }
  const quote = await getQuote([item], buyer)
  assert.equal(quote.totalPrice, 20000)
  assert.equal(quote.sellerAllocations[0].platformFeePence, 100000)
  assert.equal(quote.sellerAllocations[0].sellerNetPence, 1900000)
  await assert.rejects(getQuote([item], seller), /own listings/)
  await assert.rejects(getQuote([item, { ...item, seller: buyer }], buyer), /one seller/)
  delete process.env['NG_PAYSTACK_SUBACCOUNT_' + seller.toUpperCase()]
  await assert.rejects(getQuote([item], buyer), /not ready/)
})

test('campaign requires approval and current terms, reserves a slot and verifies a signed payment once', async t => {
  setup(t)
  const user = { _id: seller, email: 'seller@example.test', sellerProfile: { marketCode: 'NG' } }
  const body = { listingId, marketCode: 'NG', startDate: '2030-01-01', planCode: 'homepage_hero_7',
    termsVersion: getMarketplaceConfig('NG').promotionTermsVersion }
  t.mock.method(Product, 'exists', async () => true)
  t.mock.method(Promotion, 'exists', async () => false)
  t.mock.method(Promotion.collection, 'createIndex', async () => {})
  t.mock.method(Promotion.collection, 'indexes', async () => [])
  t.mock.method(Promotion, 'updateMany', async () => {})
  t.mock.method(Promotion, 'find', query => ({ select: () => query.status === 'scheduled' ? [] : { lean: async () => [] } }))
  const book = handler('/promotions')
  assert.equal((await call(book, { user, body })).code, 409)
  assert.equal((await call(book, { user, body: { ...body, termsVersion: 'old' } })).code, 400)
  let record
  t.mock.method(Promotion, 'create', async data => {
    record = new Promotion(data)
    await record.validate()
    return record
  })
  t.mock.method(Promotion, 'updateOne', async (filter, update) => {
    Object.assign(record, update.$set)
    return { modifiedCount: 1 }
  })
  t.mock.method(Promotion, 'findOne', async filter => filter.paymentReference === record.paymentReference ? record : null)
  t.mock.method(Promotion, 'findOneAndUpdate', async (filter, update) => {
    Object.assign(record, update.$set)
    return record
  })
  let charged
  t.mock.method(global, 'fetch', async (url, options) => {
    if (options.method === 'POST') {
      charged = JSON.parse(options.body)
      return Response.json({ status: true, data: { reference: charged.reference, authorization_url: 'https://checkout.paystack.com/demo' } })
    }
    return Response.json({ status: true, data: { ...charged, status: 'success', id: 77, domain: 'test' } })
  })
  const response = await call(book, { user, body: { ...body, planCode: 'homepage_spotlight_7', amount: 1 } })
  assert.equal(response.code, 200)
  assert.equal(charged.amount, 500000)
  assert.equal(record.status, 'pending_payment')
  const raw = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: charged.reference } }))
  const signature = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex')
  assert.equal((await call(webhook, { body: raw, get: () => 'bad' })).code, 401)
  assert.equal(record.status, 'pending_payment')
  for (let i = 0; i < 2; i++) assert.equal((await call(webhook, { body: raw, get: name => name === 'x-paystack-signature' ? signature : undefined })).code, 200)
  assert.equal(record.status, 'scheduled')
  assert.equal(Promotion.findOneAndUpdate.mock.callCount(), 1)
})

test('unpaid campaigns can be cancelled without cancelling paid bookings', async t => {
  setup(t)
  const cancel = handler('/promotions/:id/cancel')
  const req = { params: { id: listingId }, user: { _id: seller } }
  t.mock.method(Promotion, 'findOne', () => ({ select: async () => ({ status: 'pending_review' }) }))
  t.mock.method(Promotion, 'findOneAndUpdate', async filter => filter.seller === seller && filter.status === 'pending_review')
  assert.equal((await call(cancel, req)).data.status, 'cancelled')
  t.mock.method(Promotion, 'findOne', () => ({ select: async () => null }))
  assert.equal((await call(cancel, req)).code, 409)
})

test('buyer payment requires the exact amount and NGN, and a replay cannot fulfil twice', async t => {
  setup(t)
  const ref = paystack.reference('order')
  const order = { status: 'Pending', stockReserved: true, reservationExpiresAt: new Date(Date.now() + 60000),
    totalPricePence: 1000000, sellerAllocations: [{}], save: t.mock.fn(async () => {}) }
  t.mock.method(Order, 'findOne', async filter => filter.buyer === buyer && filter.paymentReference === ref ? order : null)
  const payment = { reference: ref, status: 'success', currency: 'GBP', amount: 1000000, domain: 'test', id: 123 }
  t.mock.method(paystack, 'verify', async () => payment)
  await assert.rejects(settle(ref, seller), /unavailable/)
  await assert.rejects(settle(ref, buyer), /manual review/)
  payment.currency = 'NGN'
  payment.amount = 1
  await assert.rejects(settle(ref, buyer), /manual review/)
  payment.amount = 1000000
  await settle(ref, buyer)
  await settle(ref, buyer)
  assert.equal(order.isPaid, true)
  assert.equal(order.status, 'Processing')
  assert.equal(order.save.mock.callCount(), 1)
})

test('Paystack signed ping verifies the raw body and timestamp and rejects legacy downgrade', async t => {
  setup(t)
  process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec_fixture'
  const raw = Buffer.from('{"event":"ping"}')
  const now = Math.floor(Date.now() / 1000)
  const signature = createHmac('sha512', process.env.PAYSTACK_WEBHOOK_SECRET).update(now + '.').update(raw).digest('hex')
  const header = 't=' + now + ',v1=whk_old:' + '0'.repeat(128) + ',v1=whk_new:' + signature
  const result = await call(webhook, { body: raw, get: name => name === 'paystack-signature' ? header : undefined })
  assert.equal(result.code, 200)
  assert.equal(paystack.signed(raw, null, header, now + 301), false)
  assert.equal(paystack.signed(Buffer.from('{}'), null, header, now), false)
  const legacy = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex')
  assert.equal(paystack.signed(raw, legacy), false)
  assert.equal(paystack.signed(raw, legacy, 'bad'), false)
})
