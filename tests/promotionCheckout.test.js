const test = require('node:test')
const assert = require('node:assert/strict')
const Product = require('../models/product')

process.env.STRIPE_SECRET_KEY = 'sk_test_glory_checkout_fixture'
const routes = require('../routes/stripeRoutes')
const { getMarketplaceConfig } = require('../services/marketplaceService')
const checkout = routes.stack.find(layer => layer.route?.path === '/seller/promotions/homepage').route.stack.at(-1).handle

const request = async (body) => {
  const res = { status(code) { this.code = code; return this }, json(payload) { this.payload = payload } }
  await checkout({ user: { _id: '605bcca50301b661a8a5d930', sellerProfile: { marketCode: 'GB' } }, body }, res)
  return res
}

test('ad checkout requires a webhook and the current terms before claiming a slot', async t => {
  t.mock.method(Product, 'findOne', async () => null)
  const body = { listingId: '605bcca50301b661a8a5d961', planCode: 'homepage_spotlight_7', startDate: '2030-01-01' }
  delete process.env.STRIPE_WEBHOOK_SECRET
  assert.equal(getMarketplaceConfig('GB').promotionBillingEnabled, false)
  assert.equal((await request(body)).code, 503)
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_glory_checkout_fixture'
  t.after(() => delete process.env.STRIPE_WEBHOOK_SECRET)
  const config = getMarketplaceConfig('GB')
  assert.equal(config.promotionBillingEnabled, true)
  assert.equal((await request(body)).code, 400)
  assert.equal((await request({ ...body, termsVersion: 'superseded' })).code, 400)
  assert.equal(Product.findOne.mock.callCount(), 0)
  assert.equal((await request({ ...body, termsVersion: config.promotionTermsVersion })).code, 404)
  assert.equal(Product.findOne.mock.callCount(), 1)
})
