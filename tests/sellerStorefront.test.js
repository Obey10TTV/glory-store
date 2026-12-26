const test = require('node:test')
const assert = require('node:assert/strict')
const Product = require('../models/product')
const Promotion = require('../models/promotion')
const router = require('../routes/promotionRoutes')
const { getPromotionTier } = require('../services/marketplaceService')

const seller = '605bcca50301b661a8a5d930'
const ad = { _id: '605bcca50301b661a8a5d961', name: 'Serum' }

test('promotion tiers preserve the existing placement packages', () => {
  assert.equal(getPromotionTier('homepage_featured', 'homepage_spotlight_7'), 'regular')
  assert.equal(getPromotionTier('homepage_featured', 'homepage_spotlight_30'), 'basic')
  assert.equal(getPromotionTier('homepage_video', 'homepage_video_7'), 'premium')
  assert.equal(getPromotionTier('homepage_hero', 'homepage_hero_7'), 'premium')
})

test('storefront scopes products and premium creative to the seller and market', async t => {
  const chain = data => ({
    select() { return this },
    populate() { return this },
    lean() { return Promise.resolve(data) },
    sort() { return this },
    skip() { return this },
    limit() { return this }
  })
  const checkFilter = filter => {
    assert.equal(filter.seller, seller)
    assert.equal(filter.marketCode, 'CA')
    assert.equal(filter.approvalStatus, 'approved')
    assert.deepEqual(filter.planVisibilityStatus, { $ne: 'paused' })
  }
  let storefrontPublished = false
  const expiresAt = new Date('2099-01-01')
  let settings = { storefrontExpiresAt: expiresAt, storefrontMarket: 'CA' }
  t.mock.method(Product, 'findOne', filter => {
    checkFilter(filter)
    return chain({ brand: 'Glory Beauty', seller: { sellerProfile: { storeName: 'Glory Boutique', storefrontPublished, ...settings, phone: 'private' } } })
  })
  t.mock.method(Product, 'countDocuments', async filter => { checkFilter(filter); return 1 })
  t.mock.method(Product, 'find', filter => {
    checkFilter(filter)
    if (typeof filter.category === 'string') assert.equal(filter.category, 'Skincare')
    const result = chain([ad])
    result.limit = async () => [ad]
    return result
  })
  const endsAt = new Date('2030-01-10T00:00:00Z')
  const validCampaign = { listing: ad, placement: 'homepage_video', creativeMediaUrl: 'https://example.test/creative.mp4', creativeType: 'video', endsAt, paymentReference: 'private' }
  let campaigns = [validCampaign]
  t.mock.method(Promotion, 'find', filter => {
    assert.equal(filter.seller, seller)
    assert.equal(filter.marketCode, 'CA')
    assert.equal(filter.status, 'active')
    assert.equal(filter.$or[1].creativeReviewStatus, 'approved')
    assert.ok(filter.startsAt.$lte instanceof Date)
    assert.ok(filter.endsAt.$gt instanceof Date)
    const result = chain(campaigns)
    result.populate = ({ match }) => { checkFilter(match); return result }
    return result
  })
  const handler = router.stack.find(layer => layer.route?.path === '/storefront/:sellerId').route.stack[0].handle
  const respond = async (query = {}) => {
    const res = { setHeader() {}, status(code) { this.statusCode = code; return this }, json(payload) { this.payload = payload; return this } }
    await handler({ params: { sellerId: seller }, query: { market: 'CA', ...query } }, res)
    return { status: res.statusCode || 200, ...res.payload }
  }
  const premium = await respond()
  assert.deepEqual(premium.store, {
    name: 'Glory Boutique', marketCode: 'CA', expiresAt,
    promotion: { placement: 'homepage_video', mediaUrl: validCampaign.creativeMediaUrl, mediaType: 'video', featuredProductId: ad._id, endsAt }
  })
  assert.deepEqual(premium.items, [ad])
  campaigns = [{ ...validCampaign, listing: null }]
  assert.equal((await respond()).status, 404)
  campaigns = [{ listing: ad, placement: 'homepage_featured' }]
  assert.equal((await respond()).status, 200)
  campaigns = []
  storefrontPublished = true
  const regular = await respond()
  assert.deepEqual(regular.store, { name: 'Glory Boutique', marketCode: 'CA', expiresAt })
  settings = { ...settings,
    storefrontLayouts: { hero: 'editorial', Skincare: 'bold' },
    storefrontMotion: { Skincare: 'rise' },
    storefrontCategories: ['Skincare']
  }
  const { store } = await respond()
  assert.deepEqual(store.layouts, settings.storefrontLayouts)
  assert.deepEqual(store.motion, settings.storefrontMotion)
  assert.deepEqual(store.rows, [{ category: 'Skincare', items: [ad], more: false }])
  assert.equal((await respond({ category: 'Haircare' })).status, 404)
  assert.deepEqual((await respond({ category: 'Skincare' })).items, [ad])
  settings.storefrontExpiresAt = new Date('2020-01-01')
  assert.equal((await respond()).status, 404)
  settings.storefrontExpiresAt = expiresAt
  settings.storefrontMarket = 'US'
  assert.equal((await respond()).status, 404)
})
