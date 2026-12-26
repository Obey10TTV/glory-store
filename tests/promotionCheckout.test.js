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

test('hero and video creatives must have receipts for the correct seller and placement', async t => {
  const router = require('../routes/promotionRoutes')
  const handler = router.stack.find(layer => layer.route?.path === '/creative-drafts').route.stack.at(-1).handle
  const { signMedia } = require('../utils/sellerMedia')
  const user = { _id: '605bcca50301b661a8a5d930', sellerProfile: { marketCode: 'GB' } }
  const url = 'https://res.cloudinary.com/glory/video/upload/glory-store/promotions/' + user._id + '/sample.mp4'
  const body = {
    listingId: '605bcca50301b661a8a5d961', planCode: 'homepage_hero_7',
    creativeHeadline: 'Test campaign', creativeCopy: 'A campaign for testing', creativeSafetyDeclaration: true,
    creativeMediaUrl: url, creativeMediaType: 'video'
  }
  t.mock.method(Product, 'findOne', async () => null)
  const check = async receipt => {
    const res = { status(code) { this.code = code; return this }, json() {} }
    await handler({ user, body: { ...body, creativeReceipt: receipt } }, res)
    return res.code
  }
  const prior = process.env.JWT_SECRET
  process.env.JWT_SECRET = 'test-fixture'
  t.after(() => { if (prior === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prior })
  assert.equal(await check(undefined), 400)
  assert.equal(await check(signMedia(user._id, 'homepage_video', url, 'video')), 400)
  assert.equal(await check(signMedia(user._id, 'homepage_hero', url, 'video')), 404)
  assert.equal(Product.findOne.mock.callCount(), 1)
})

test('Stripe verifies paid ads once in each supported market and rejects incorrect amounts and currencies', async t => {
  const Promotion = require('../models/promotion')
  const AuditLog = require('../models/auditLog')
  const seller = '605bcca50301b661a8a5d930'
  const listing = { _id: '605bcca50301b661a8a5d961', seller, approvalStatus: 'approved', countInStock: 1 }
  t.mock.method(Product, 'findById', async () => listing)
  t.mock.method(AuditLog, 'create', async () => ({}))
  let promotion
  t.mock.method(Promotion, 'findById', () => ({ select: async () => promotion }))
  for (const [marketCode, currency] of Object.entries({ GB: 'GBP', CA: 'CAD', US: 'USD' })) {
    const plan = require('../services/marketplaceService').getPromotionPlan('homepage_hero_7', marketCode)
    const paymentReservedAt = new Date()
    let writes = 0
    promotion = {
      _id: '605bcca50301b661a8a5d922', seller, listing: listing._id, marketCode, currency,
      planCode: plan.code, amountPence: plan.feeMinor, paymentReference: 'checkout', paymentReservedAt,
      status: 'pending_payment', startsAt: new Date(Date.now() + 86400000), endsAt: new Date(Date.now() + 8 * 86400000),
      async save() { writes++ }
    }
    const session = {
      id: 'checkout', payment_status: 'paid', currency: currency.toLowerCase(), amount_subtotal: plan.feeMinor,
      payment_intent: 'intent', metadata: { purpose: 'homepage_promotion', promotionId: promotion._id,
        userId: seller, reservation: String(paymentReservedAt.getTime()), planCode: plan.code, marketCode }
    }
    assert.equal(await routes.applyHomepagePromotionSession({ ...session, payment_status: 'unpaid' }), null)
    await assert.rejects(routes.applyHomepagePromotionSession({ ...session, amount_subtotal: 1 }), /amount/)
    await assert.rejects(routes.applyHomepagePromotionSession({ ...session, currency: 'ngn' }), /amount/)
    assert.equal((await routes.applyHomepagePromotionSession(session)).status, 'scheduled')
    await routes.applyHomepagePromotionSession(session)
    assert.equal(writes, 1)
  }
})
