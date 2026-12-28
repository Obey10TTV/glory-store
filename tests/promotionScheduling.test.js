const test = require('node:test')
const assert = require('node:assert/strict')
const {
  createCampaignWindow,
  readPromotionCapacity
} = require('../services/promotionService')

test('campaign windows start on the selected future day and preserve full duration', () => {
  const now = new Date('2026-08-26T12:00:00.000Z')
  const window = createCampaignWindow({
    startDate: '2026-08-28',
    durationDays: 7,
    now
  })

  assert.equal(window.startsAt.toISOString(), '2026-08-28T00:00:00.000Z')
  assert.equal(window.endsAt.toISOString(), '2026-09-04T00:00:00.000Z')
})

test('campaign scheduling rejects past, malformed, and overlong bookings', () => {
  const now = new Date('2026-08-26T12:00:00.000Z')
  assert.equal(createCampaignWindow({ startDate: '2026-08-26', durationDays: 7, now }), null)
  assert.equal(createCampaignWindow({ startDate: '26-08-2026', durationDays: 7, now }), null)
  assert.equal(createCampaignWindow({ startDate: '2026-08-28', durationDays: 32, now }), null)
})

test('homepage inventory is deliberately finite by placement type', () => {
  assert.equal(readPromotionCapacity('GB', 'homepage_featured'), 8)
  assert.equal(readPromotionCapacity('GB', 'homepage_hero'), 3)
  assert.equal(readPromotionCapacity('GB', 'homepage_video'), 1)
})

test('an approved draft expires by its payment reservation time', async t => {
  const Promotion = require('../models/promotion')
  const { releaseExpiredPromotionSlots } = require('../services/promotionService')
  const update = t.mock.method(Promotion, 'updateMany', async () => ({}))
  await releaseExpiredPromotionSlots(new Date('2026-11-30T12:00:00Z'))
  const [filter] = update.mock.calls[1].arguments
  for (const call of update.mock.calls) {
    assert.deepEqual(call.arguments[1].$unset, { slotNumber: 1, reservedDays: 1 })
  }
  const threshold = new Date('2026-11-30T11:25:00Z')
  assert.equal(filter.status, 'pending_payment')
  assert.deepEqual(filter.$or, [
    { paymentReservedAt: { $lte: threshold } },
    { paymentReservedAt: { $exists: false }, createdAt: { $lte: threshold } }
  ])
})

test('overlapping starts compete for the last space, while an adjacent booking can reuse it', async t => {
  const Promotion = require('../models/promotion')
  const { reserveHomepagePromotion } = require('../services/promotionService')
  const previous = process.env.GB_HERO_CAPACITY
  process.env.GB_HERO_CAPACITY = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.GB_HERO_CAPACITY
    else process.env.GB_HERO_CAPACITY = previous
  })
  const claims = new Set()
  t.mock.method(Promotion.collection, 'createIndex', async (keys, options) => {
    assert.equal(options.unique, true)
    assert.deepEqual(keys, { marketCode: 1, placement: 1, slotNumber: 1, reservedDays: 1 })
  })
  t.mock.method(Promotion.collection, 'indexes', async () => [])
  t.mock.method(Promotion, 'updateMany', async () => ({}))
  // Both requests see an empty schedule before the unique index arbitrates the writes.
  t.mock.method(Promotion, 'find', query => ({
    select: () => query.status === 'scheduled' ? [] : { lean: async () => [] }
  }))
  t.mock.method(Promotion, 'create', async data => {
    const keys = data.reservedDays.map(day => day.toISOString())
    if (keys.some(key => claims.has(key))) throw Object.assign(new Error('Duplicate'), { code: 11000 })
    keys.forEach(key => claims.add(key))
    return data
  })
  const book = startDate => reserveHomepagePromotion({
    marketCode: 'GB', placement: 'homepage_hero', durationDays: 7
  }, { startDate })
  const results = await Promise.all([book('2099-01-01'), book('2099-01-04')])
  assert.equal(results.filter(Boolean).length, 1)
  const winner = results.find(Boolean)
  assert.equal(winner.reservedDays.length, 7)
  assert.equal(winner.reservedDays[0].getTime(), winner.startsAt.getTime())
  assert.equal(await book(winner.reservedDays[6].toISOString().slice(0, 10)), null)
  assert.ok(await book(winner.endsAt.toISOString().slice(0, 10)))
})

test('seven fragrance bookings fill one market and the next date opens after expiry', async t => {
  const Promotion = require('../models/promotion')
  const { getAvailablePromotionStartDates } = require('../services/promotionService')
  const { getPromotionPlan } = require('../services/marketplaceService')
  const plan = getPromotionPlan('fragrance_spotlight_7', 'GB')
  assert.equal(plan.requiresCreative, false)
  const now = new Date('2030-01-01T12:00:00Z')
  const window = createCampaignWindow({ startDate: '2030-01-02', durationDays: 7, now })
  const booked = Array.from({ length: 7 }, (_, i) => ({ slotNumber: i + 1, ...window }))
  t.mock.method(Promotion, 'find', query => ({
    select: () => ({ lean: async () => query.marketCode === 'GB' && query.placement === plan.placement ? booked : [] })
  }))
  const dates = marketCode => getAvailablePromotionStartDates({ marketCode, placement: plan.placement, durationDays: 7, now })
  assert.equal(readPromotionCapacity('GB', plan.placement), 7)
  assert.equal((await dates('GB'))[0], '2030-01-09')
  assert.equal((await dates('NG'))[0], '2030-01-02')
})
