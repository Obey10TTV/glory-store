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
  const threshold = new Date('2026-11-30T11:25:00Z')
  assert.equal(filter.status, 'pending_payment')
  assert.deepEqual(filter.$or, [
    { paymentReservedAt: { $lte: threshold } },
    { paymentReservedAt: { $exists: false }, createdAt: { $lte: threshold } }
  ])
})
