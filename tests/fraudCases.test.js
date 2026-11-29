const test = require('node:test')
const assert = require('node:assert/strict')
const { Types } = require('mongoose')
const email = require('../utils/email')
const ListingReport = require('../models/listingReport')
const { FraudCase } = ListingReport
const User = require('../models/user')
const Conversation = require('../models/conversation')
const Product = require('../models/product')
const AuditLog = require('../models/auditLog')
const { hasOpenFraudCase } = require('../services/fraudCaseService')
const conversationRoutes = require('../routes/conversationRoutes')

const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this },
  json(body) { this.body = body; return this }
})
const handler = (router, path) => router.stack.find(layer => layer.route?.path === path).route.stack.at(-1).handle
const id = () => new Types.ObjectId()

test('buyers and sellers cannot start or send marketplace messages', async () => {
  for (const path of ['/', '/:id/messages']) {
    const postRoute = conversationRoutes.stack.find(layer => layer.route?.path === path && layer.route.methods.post)
    assert.ok(postRoute)
    const res = response()
    await postRoute.route.stack.at(-1).handle({}, res)
    assert.equal(res.statusCode, 410)
    assert.match(res.body.message, /Contact Glory support/)
  }
})

test('a seller payment report preserves evidence and identifies the buyer', async (t) => {
  const buyer = id()
  const seller = id()
  const listing = id()
  const thread = id()
  const caseId = id()
  const sentAt = new Date()
  const chain = result => ({
    select() { return this },
    slice() { return this },
    async lean() { return result }
  })
  t.mock.method(email, 'sendTrustSafetyAlert', async () => {})
  t.mock.method(Conversation, 'findOne', filter => {
    assert.deepEqual(filter.$or, [{ buyer: seller }, { seller }])
    return chain({ _id: thread, listing, buyer, seller, messages: [{ body: 'Sample message', sender: buyer, sentAt }] })
  })
  t.mock.method(User, 'findById', () => chain({ sellerProfile: {
    storeName: 'Sample Beauty',
    identityVerification: { status: 'verified', sessionId: 'test-reference', passportImage: 'excluded' }
  } }))
  t.mock.method(Product, 'findById', () => chain({ name: 'Sample comb' }))
  t.mock.method(AuditLog, 'create', async () => {})
  t.mock.method(FraudCase, 'exists', async () => null)
  const create = t.mock.method(FraudCase, 'create', async (report) => ({ ...report, _id: caseId, id: String(caseId) }))
  const post = handler(require('../routes/reportRoutes'), '/conversations/:id/payment-fraud')
  const res = response()
  await post({ params: { id: String(thread) }, body: { detail: 'The bank transaction is missing.' }, user: { _id: seller } }, res)
  assert.equal(res.statusCode, 201)
  assert.equal(res.body.reference, caseId)
  assert.equal(res.body.evidence, undefined)
  const record = create.mock.calls[0].arguments[0]
  assert.equal(record.reportedAccount, buyer)
  assert.equal(record.reportedRole, 'buyer')
  assert.equal(record.evidence.sellerId, String(seller))
  assert.equal(record.evidence.verification.reference, 'test-reference')
  assert.equal(record.evidence.verification.passportImage, undefined)
  assert.equal(record.evidence.conversation.messages[0].body, 'Sample message')
})

test('an open fraud case blocks deletion for either involved account', async (t) => {
  const userId = id()
  t.mock.method(FraudCase, 'exists', async query => {
    assert.deepEqual(query.$or, [{ reportedAccount: userId }, { reporter: userId }])
    assert.deepEqual(query.status.$in, ['received', 'in_review'])
    return { _id: id() }
  })
  t.mock.method(ListingReport, 'exists', async () => null)
  assert.equal(await hasOpenFraudCase(userId), true)
  t.mock.method(User, 'findById', () => ({ select: async () => ({ _id: userId, isSeller: true }) }))
  const remove = t.mock.method(User, 'findOneAndDelete', async () => { throw new Error('Deletion must not run') })
  const res = response()
  await handler(require('../routes/adminRoutes'), '/users/:id')({
    params: { id: String(userId) }, user: { _id: id() }
  }, res)
  assert.equal(res.statusCode, 409)
  assert.equal(remove.mock.callCount(), 0)
})

test('seller cannot confirm a transaction without independently checking payment', async (t) => {
  const buyer = id()
  const seller = id()
  const thread = id()
  t.mock.method(Conversation, 'findById', async () => ({
    _id: thread, buyer, seller, status: 'open', messages: [{ sender: buyer }, { sender: seller }]
  }))
  const update = t.mock.method(Conversation, 'updateOne', async () => { throw new Error('Confirmation must not run') })
  const res = response()
  await handler(conversationRoutes, '/:id/transaction-confirmation')({
    params: { id: String(thread) }, body: { paymentChecked: 'true' }, user: { _id: seller }
  }, res)
  assert.equal(res.statusCode, 400)
  assert.match(res.body.message, /payment has cleared/)
  assert.equal(update.mock.callCount(), 0)
})
