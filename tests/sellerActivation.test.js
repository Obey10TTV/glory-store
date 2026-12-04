const test = require('node:test')
const assert = require('node:assert/strict')
const User = require('../models/user')
const Product = require('../models/product')
const { verifiedSeller } = require('../middleware/auth')
const { getMarketplaceConfig } = require('../services/marketplaceService')
const { applySellerActivationSession } = require('../routes/stripeRoutes')
const userRoutes = require('../routes/userRoutes')
const AuditLog = require('../models/auditLog')

const user = {
  _id: '605bcca50301b661a8a5d930',
  isSeller: true,
  isEmailVerified: true,
  twoFactor: { enabled: true },
  sellerProfile: {
    brandName: 'Example Beauty', marketCode: 'GB', verificationStatus: 'verified', activationStatus: 'unpaid',
    identityVerification: { status: 'verified' },
  }
}

const gate = async (account) => {
  let allowed = false
  const res = { status(code) { this.code = code; return this }, json(payload) { this.payload = payload } }
  await verifiedSeller({ user: account }, res, () => { allowed = true })
  return { allowed, res }
}

test('activation defaults use each seller market currency', () => {
  assert.deepEqual(['GB', 'US', 'CA'].map(market => {
    const c = getMarketplaceConfig(market)
    return [c.currency, c.sellerActivationFeeMinor, c.sellerActivationRequired]
  }), [['GBP', 5000, true], ['USD', 6500, true], ['CAD', 9000, true]])
})

test('a verified buyer can enable selling on the same account without granting listing access', async t => {
  const setup = userRoutes.stack.find(layer => layer.route?.path === '/seller/setup').route.stack.at(-1).handle
  const buyer = { _id: user._id, email: 'buyer@example.test', isSeller: false, isEmailVerified: true }
  const seller = new User({
    ...buyer, isSeller: true, sellerProfile: { brandName: 'Example Beauty', marketCode: 'CA' },
  })
  const update = t.mock.method(User, 'findOneAndUpdate', async () => seller)
  t.mock.method(AuditLog, 'create', async () => ({}))

  const enable = async (account, marketCode = 'CA') => {
    const res = { status(code) { this.code = code; return this }, json(payload) { this.payload = payload } }
    await setup({ user: account, body: { brandName: '  Example Beauty  ', marketCode } }, res)
    return res
  }

  assert.equal((await enable(buyer, 'invalid')).code, 400)
  assert.equal((await enable({ ...buyer, isEmailVerified: false })).code, 403)
  assert.equal((await enable({ ...buyer, isAdmin: true })).code, 403)
  assert.equal(update.mock.callCount(), 0)
  const response = await enable(buyer)
  assert.equal(response.payload._id.toString(), buyer._id)
  assert.equal(response.payload.email, buyer.email)
  assert.equal(response.payload.isSeller, true)
  assert.equal((await gate(seller)).res.code, 403)
  assert.deepEqual(update.mock.calls[0].arguments[1].$set, {
    isSeller: true,
    'sellerProfile.brandName': 'Example Beauty',
    'sellerProfile.marketCode': 'CA',
    'sellerProfile.country': 'Canada',
    'sellerProfile.activationCurrency': 'CAD',
    'sellerProfile.membershipCurrency': 'CAD',
    'sellerProfile.acceptedPaymentMethods': ['card'],
  })
  assert.equal((await enable(seller)).payload._id.toString(), buyer._id)
  assert.equal(update.mock.callCount(), 1)
})

test('new unpaid sellers cannot upload; activated and existing sellers retain access', async t => {
  const listing = t.mock.method(Product, 'exists', async () => null)
  assert.equal((await gate(user)).res.code, 403)
  const paid = { ...user, sellerProfile: { ...user.sellerProfile, activationStatus: 'paid' } }
  assert.equal((await gate(paid)).allowed, true)
  assert.equal((await gate({ ...paid, sellerProfile: { ...paid.sellerProfile, brandName: '' } })).res.code, 403)
  assert.equal((await gate({ ...paid, sellerProfile: { ...paid.sellerProfile, identityVerification: { status: 'processing' } } })).res.code, 403)
  assert.equal(listing.mock.callCount(), 1)

  listing.mock.mockImplementation(async () => ({ _id: 'existing-listing' }))
  const waive = t.mock.method(User, 'findOneAndUpdate', async () => ({ sellerProfile: { activationStatus: 'waived' } }))
  assert.equal((await gate(user)).allowed, true)
  assert.equal(waive.mock.calls[0].arguments[1].$set['sellerProfile.activationStatus'], 'waived')
})

test('Stripe confirms the booked amount and session before unlocking the seller', async t => {
  const pending = { ...user, sellerProfile: {
    ...user.sellerProfile, activationStatus: 'pending', activationCurrency: 'GBP',
    activationAmountPence: 4999, activationPaymentReference: 'cs_expected'
  } }
  const session = { id: 'cs_expected', payment_status: 'paid', currency: 'gbp', amount_subtotal: 4999, metadata: {
    purpose: 'seller_activation', marketCode: 'GB', userId: user._id
  } }
  t.mock.method(User, 'findById', async () => pending)
  const activate = t.mock.method(User, 'findOneAndUpdate', async () => ({ ...pending, sellerProfile: { ...pending.sellerProfile, activationStatus: 'paid' } }))
  assert.equal(await applySellerActivationSession({ ...session, payment_status: 'unpaid' }), null)
  await assert.rejects(applySellerActivationSession({ ...session, id: 'cs_other' }), /does not match this store/)
  await assert.rejects(applySellerActivationSession({ ...session, amount_subtotal: 5000 }), /currency or amount/)
  assert.equal(activate.mock.callCount(), 0)
  assert.equal((await applySellerActivationSession(session)).sellerProfile.activationStatus, 'paid')
  assert.equal(activate.mock.calls[0].arguments[0]['sellerProfile.activationStatus'], 'pending')
})
