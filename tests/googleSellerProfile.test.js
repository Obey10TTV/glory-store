const test = require('node:test')
const assert = require('node:assert/strict')
const express = require('express')
const User = require('../models/user')
const auth = require('../middleware/auth')

test('Google-only sellers can save Nigerian store details but cannot skip verification', async t => {
  const seller = new User({
    name: 'Example Seller', email: 'seller@example.org', googleSubject: 'test-google-identity',
    isEmailVerified: true, isSeller: true,
    sellerProfile: { brandName: 'Example', marketCode: 'NG', country: 'Nigeria' }
  })
  t.mock.method(auth, 'protect', (req, res, next) => {
    req.user = { _id: seller._id }
    next()
  })
  t.mock.method(User, 'findById', () => ({
    select: async fields => {
      assert.equal(fields, '+googleSubject')
      return seller
    }
  }))
  t.mock.method(seller, 'save', async () => {
    await seller.validate()
    return seller
  })
  const deliver = t.mock.method(require('../utils/email'), 'sendOtpEmail', async () => {
    throw new Error('Resend email request failed (HTTP 403)')
  })
  const app = express()
  app.use((req, res, next) => { req.requestId = 'test-reference'; next() })
  app.use(express.json())
  app.use('/api/users', require('../routes/userRoutes'))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await require('node:events').once(server, 'listening')
  const save = body => fetch('http://127.0.0.1:' + server.address().port + '/api/users/seller-profile', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  })
  const response = await save({
    ...seller.toJSON().sellerProfile, storeName: 'Example Store', businessEmail: 'shop@example.org',
    phone: '+2348012345678', city: 'Lagos', province: 'Lagos', taxStatus: 'not_applicable',
    businessType: 'independent_seller', submitForReview: false
  })
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.equal(data.sellerProfile.storeName, 'Example Store')
  assert.equal(data.sellerProfile.membershipCurrency, 'NGN')
  assert.equal(data.sellerProfile.verificationStatus, 'incomplete')
  assert.equal(data.twoFactorEnabled, false)
  assert.equal(JSON.stringify(data).includes(seller.googleSubject), false)
  assert.equal((await save({ submitForReview: true })).status, 403)

  const start = () => fetch('http://127.0.0.1:' + server.address().port + '/api/users/2fa/enable/start', { method: 'POST' })
  const invalidate = t.mock.method(User, 'updateOne', async (filter, update) => {
    assert.equal(filter['twoFactor.pending.codeHash'], seller.twoFactor.pending.codeHash)
    assert.equal(filter['twoFactor.pending.lastSentAt'], seller.twoFactor.pending.lastSentAt)
    assert.equal(update.$unset['twoFactor.pending.codeHash'], 1)
    seller.twoFactor.pending.codeHash = ''
    seller.twoFactor.pending.expiresAt = undefined
  })
  const failed = await start()
  assert.equal(failed.status, 503)
  const result = await failed.json()
  assert.equal(result.requestId, 'test-reference')
  assert.match(result.message, /could not send your security code/)
  assert.equal(invalidate.mock.callCount(), 1)
  assert.equal((await start()).status, 429)
  assert.equal(seller.twoFactor.enabled, false)
  seller.twoFactor.pending.lastSentAt = new Date(0)
  deliver.mock.mockImplementation(async () => {})
  assert.equal((await start()).status, 200)
  assert.equal(deliver.mock.callCount(), 2)
  assert.ok(seller.twoFactor.pending.codeHash)
})
