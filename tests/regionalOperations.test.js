const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const express = require('express')
const cookieParser = require('cookie-parser')
const User = require('../models/user')
const Grant = require('../models/adminMarketGrant')
const Requirement = require('../models/regionalRequirement')
const AuditLog = require('../models/auditLog')
const { SellerEvidenceFile } = require('../models/sellerEvidenceFile')
const { createAccessToken, ACCESS_COOKIE } = require('../utils/authSession')
const { getMarketplaceConfig, getPromotionPlans, getSellerPlans, MARKET_CODES } = require('../services/marketplaceService')
const { getOpenMarketCodes, requireOpenMarket } = require('../services/regionalOperations')

test('pausing Nigeria rejects explicit Nigerian requests while other markets stay available', t => {
  const previous = process.env.GLORY_NIGERIA_ENABLED
  process.env.GLORY_NIGERIA_ENABLED = 'false'
  t.after(() => {
    if (previous === undefined) delete process.env.GLORY_NIGERIA_ENABLED
    else process.env.GLORY_NIGERIA_ENABLED = previous
  })
  assert.deepEqual(MARKET_CODES, ['GB', 'US', 'CA'])
  assert.equal(getMarketplaceConfig('GB').currency, 'GBP')
  for (const value of ['NG', 'nga', ' Nigeria ']) {
    let response
    requireOpenMarket({ query: {}, body: { marketCode: value } }, {
      status: code => ({ json: () => { response = code } })
    }, () => assert.fail('A pre-launch market reached a trading handler'))
    assert.equal(response, 409)
  }
  let continued = false
  requireOpenMarket({ query: { market: 'CA' } }, {}, () => { continued = true })
  assert.equal(continued, true)
})

test('Nigeria opens for free listings by default even when other markets have checkout enabled', t => {
  for (const [key, value] of Object.entries({
    PLATFORM_COMMISSION_BPS: undefined, GLORY_NIGERIA_ENABLED: undefined, GLORY_DIRECT_CHECKOUT: 'true', STRIPE_SECRET_KEY: 'test-key',
    STRIPE_WEBHOOK_SECRET: 'test-webhook', NG_SELLER_ACTIVATION_FEE_MINOR: '50000'
  })) {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }

  assert.deepEqual(getOpenMarketCodes(), [...MARKET_CODES, 'NG'])
  let allowed = false
  requireOpenMarket({ query: { market: 'NG' } }, {}, () => { allowed = true })
  assert.equal(allowed, true)

  for (const code of ['GB', 'US', 'CA']) {
    assert.equal(getMarketplaceConfig(code).platformCommissionBps, 500)
    assert.equal(getMarketplaceConfig(code).directCheckoutEnabled, true)
  }
  process.env.PLATFORM_COMMISSION_BPS = '0'
  assert.equal(getMarketplaceConfig('GB').directCheckoutEnabled, false)
  const config = getMarketplaceConfig('NG')
  assert.equal(config.currency, 'NGN')
  assert.equal(config.directCheckoutEnabled, false)
  assert.equal(config.promotionBillingEnabled, false)
  assert.equal(config.sellerActivationRequired, false)
  assert.equal(config.sellerActivationFeeMinor, 0)
  assert.deepEqual(getSellerPlans('NG').map(plan => plan.code), ['starter'])
  assert.deepEqual(getPromotionPlans('NG').map(plan => plan.feeMinor), [500000, 1500000, 2500000, 1500000, 4500000, 500000])
})

test('regional readiness requires assigned roles, independent decisions and the current revision', async t => {
  process.env.JWT_SECRET = 'regional-operations-synthetic-test-secret'
  const account = (attributes = {}) => new User({
    verificationReviewerAccount: true, isEmailVerified: true, twoFactor: { enabled: true },
    authSessions: [{ sessionId: 'regional-test', mfaVerified: true, expiresAt: new Date(Date.now() + 120000) }],
    ...attributes
  })
  const manager = account()
  const approver = account()
  const owner = account({ verificationReviewerAccount: false, isAdmin: true, isSuperAdmin: true })
  const outsider = account()
  const assignments = new Map([
    [String(manager._id), [{ marketCode: 'NG', role: 'regional_manager' }, { marketCode: 'NG', role: 'regional_approver' }]],
    [String(approver._id), [{ marketCode: 'NG', role: 'regional_approver' }]]
  ])
  const records = new Map()
  const audits = []
  const session = {}

  t.mock.method(User, 'findById', id => ({ select: async () => [manager, approver, owner, outsider].find(user => String(user._id) === id) }))
  t.mock.method(Grant, 'find', query => ({ select: () => ({ lean: async () => (assignments.get(String(query.account)) || []).filter(grant => typeof query.role !== 'string' || grant.role === query.role) }) }))
  t.mock.method(Grant, 'exists', async query => assignments.get(String(query.account))?.some(grant => grant.role === query.role && grant.marketCode === query.marketCode))
  t.mock.method(Grant, 'findOneAndUpdate', async (query, update, options) => {
    assert.equal(options.session, session)
    assert.equal(query.revokedAt, null)
    assert.equal(update.$inc.__v, 1)
    return assignments.get(String(query.account))?.find(grant => grant.role === query.role && grant.marketCode === query.marketCode)
  })
  t.mock.method(Requirement.db, 'transaction', callback => callback(session))
  t.mock.method(Requirement, 'findOne', ({ key }) => ({ session: async () => records.get(key) }))
  t.mock.method(Requirement, 'find', () => ({ select: fields => ({
    lean: async () => [...records.values()].map(record => ({
      marketCode: record.marketCode, key: record.key, status: record.status, revision: record.revision,
      ...(fields.includes('reference') && { reference: record.reference, reviewNote: record.reviewNote })
    }))
  }) }))
  t.mock.method(Requirement.prototype, 'save', async function (options) {
    assert.equal(options.session, session)
    records.set(this.key, this)
  })
  t.mock.method(AuditLog, 'create', async ([entry], options) => {
    assert.equal(options.session, session)
    audits.push(entry)
  })
  const app = express()
  app.use(express.json(), cookieParser())
  app.use('/api/admin/regional-operations', require('../routes/regionalOperationsRoutes'))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')

  const request = (user, path = '', body) => fetch(
    'http://127.0.0.1:' + server.address().port + '/api/admin/regional-operations' + path,
    {
      method: body ? 'PUT' : 'GET',
      headers: { 'Content-Type': 'application/json', Cookie: ACCESS_COOKIE + '=' + createAccessToken(String(user._id), 'regional-test') },
      body: body && JSON.stringify(body)
    }
  )
  const Order = require('../models/order')
  t.mock.method(Order, 'aggregate', async pipeline => {
    const codes = pipeline[0].$match.marketCode.$in
    assert.ok(codes.includes('NG'))
    return [
      { _id: { market: 'NG', currency: 'NGN' }, grossMerchandiseValuePence: 250000 },
      { _id: { market: 'NG', currency: 'GBP' }, grossMerchandiseValuePence: 1000 },
      { _id: { market: 'GB', currency: 'GBP' }, grossMerchandiseValuePence: 1200 }
    ]
  })
  t.mock.method(User, 'aggregate', async () => [])
  assert.equal((await request(outsider, '/summary')).status, 403)
  assert.equal((await request(approver, '/summary')).status, 403)
  const local = await (await request(manager, '/summary')).json()
  assert.deepEqual(Object.keys(local.salesByMarket), ['NG'])
  assert.equal(local.salesByMarket.NG.totalRevenue, 2500)
  assert.equal(local.staff, undefined)
  t.mock.method(AuditLog, 'aggregate', async () => [])
  t.mock.method(User, 'find', () => ({ select: () => ({ lean: async () => [] }) }))
  const global = await (await request(owner, '/summary')).json()
  assert.equal(global.salesByMarket.GB.totalRevenue, 12)
  assert.equal(global.salesByMarket.CA.currency, 'CAD')
  assert.equal(global.salesByMarket.US.currency, 'USD')
  const path = '/NG/requirements/entity'
  const submit = { action: 'submit', reference: 'NG-REG-001', revision: 0 }
  assert.equal((await request(outsider)).status, 403)
  assert.equal((await request(approver, path, submit)).status, 403)
  assert.equal((await request(manager, '/CA/requirements/entity', submit)).status, 404)
  assert.equal((await request(approver, '/NG/sellers')).status, 403)
  assert.equal((await request(manager, path, submit)).status, 200)
  const decision = { action: 'approve', note: 'Entity record reviewed.', revision: 1 }
  assert.equal((await request(manager, path, decision)).status, 403)
  assert.equal((await request(owner, path, decision)).status, 403)
  assert.equal((await request(approver, path, { ...decision, revision: 0 })).status, 409)
  assert.equal((await request(approver, path, decision)).status, 200)
  assert.equal((await request(approver, path, decision)).status, 409)

  const { markets: [summary] } = await (await request(owner)).json()
  assert.equal(summary.status, 'open')
  assert.equal(summary.requirements[0].status, 'verified')
  assert.equal(summary.requirements[0].reference, undefined)
  assert.deepEqual(audits.map(record => record.action), ['regional_requirement_submitted', 'regional_requirement_verified'])
})

test('a regional seller decision is confined to the assigned market and completes verification only after the required evidence', async t => {
  process.env.JWT_SECRET = 'regional-seller-synthetic-test-secret'
  const actor = new User({
    verificationReviewerAccount: true, isEmailVerified: true, twoFactor: { enabled: true },
    authSessions: [{ sessionId: 'manager-test', mfaVerified: true, expiresAt: new Date(Date.now() + 120000) }]
  })
  const applicant = new User({
    isSeller: true, isEmailVerified: true, twoFactor: { enabled: true },
    sellerProfile: {
      marketCode: 'CA', brandName: 'Example Beauty', storeName: 'Example', businessEmail: 'store@example.test',
      phone: '5550100', city: 'Toronto', province: 'ON', verificationStatus: 'pending', submittedAt: new Date(),
      identityVerification: { status: 'verified' },
      documents: [
        { type: 'business', status: 'approved', publicId: 'mongo:1234567890abcdef12345678' },
        { type: 'address', status: 'pending', publicId: 'mongo:1234567890abcdef12345679' },
        { type: 'identity', status: 'pending', publicId: 'mongo:1234567890abcdef12345670' }
      ]
    }
  })
  let active = true
  const audits = []
  const session = {}
  t.mock.method(User, 'findById', () => ({ select: async () => actor }))
  const grantMatches = query => active && query.marketCode === 'CA' && query.role === 'regional_manager'
    && String(query.account) === String(actor._id) && query.revokedAt === null
  t.mock.method(Grant, 'exists', async query => grantMatches(query))
  t.mock.method(Grant, 'findOneAndUpdate', async (query, _update, options) => {
    assert.equal(options.session, session)
    return grantMatches(query)
  })
  t.mock.method(User.db, 'transaction', callback => callback(session))
  t.mock.method(User, 'findOne', criteria => ({
    select: () => ({ session: async () => {
      assert.equal(criteria['sellerProfile.marketCode'], 'CA')
      assert.equal(String(criteria._id.$ne), String(actor._id))
      assert.equal(criteria.isAdmin.$ne, true)
      return String(applicant._id) === criteria._id.$eq && applicant.sellerProfile.verificationStatus === 'pending' ? applicant : null
    } })
  }))
  t.mock.method(SellerEvidenceFile, 'exists', query => ({ session: async currentSession => {
    assert.equal(currentSession, session)
    return String(query.seller) === String(applicant._id) && query._id === '1234567890abcdef12345679'
  } }))
  t.mock.method(applicant, 'save', async options => assert.equal(options.session, session))
  t.mock.method(AuditLog, 'create', async ([entry], options) => {
    assert.equal(options.session, session)
    audits.push(entry.action)
  })
  const app = express()
  app.use(express.json(), cookieParser())
  app.use('/api/admin/regional-operations', require('../routes/regionalOperationsRoutes'))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')

  const review = (market, document, body) => fetch(
    `http://127.0.0.1:${server.address().port}/api/admin/regional-operations/${market}/sellers/${applicant._id}/documents/${document._id}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: ACCESS_COOKIE + '=' + createAccessToken(String(actor._id), 'manager-test') },
      body: JSON.stringify(body)
    }
  )
  const [, address, identity] = applicant.sellerProfile.documents
  const approval = { status: 'approved', confirmedMarketCode: 'CA' }
  assert.equal((await review('GB', address, approval)).status, 403)
  assert.equal((await review('CA', identity, approval)).status, 404)
  assert.equal((await review('CA', address, { status: 'approved' })).status, 400)
  assert.equal((await review('CA', address, approval)).status, 200)
  assert.equal(applicant.sellerProfile.verificationStatus, 'verified')
  active = false
  assert.equal((await review('CA', address, approval)).status, 403)
  assert.deepEqual(audits, ['regional_seller_document_approved', 'regional_seller_verified'])
})

test('Stripe payout setup can precede checkout and requires an active in-market transfer capability', async () => {
  const { getSellerCommerceStatus, updateConnectedAccountStatus } = require('../services/stripeMarketplaceService')
  const user = { sellerProfile: { marketCode: 'GB', verificationStatus: 'verified' }, save: async () => {} }
  const config = { ...getMarketplaceConfig('GB'), directCheckoutEnabled: false, sellerActivationBillingEnabled: true, sellerActivationRequired: false }
  assert.equal((await getSellerCommerceStatus(user, config)).payouts.setupAvailable, true)
  assert.equal((await getSellerCommerceStatus(user, { ...config, billingProvider: 'paystack' })).payouts.setupAvailable, false)
  const account = { country: 'GB', details_submitted: true, charges_enabled: true, payouts_enabled: true, capabilities: { transfers: 'active' } }
  assert.equal(await updateConnectedAccountStatus(user, account), 'active')
  assert.equal(await updateConnectedAccountStatus(user, { ...account, country: 'CA' }), 'restricted')
  assert.equal(await updateConnectedAccountStatus(user, { ...account, capabilities: { transfers: 'pending' } }), 'restricted')
})
