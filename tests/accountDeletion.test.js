const test = require('node:test')
const assert = require('node:assert/strict')
const User = require('../models/user')
const Order = require('../models/order')
const Product = require('../models/product')
const Promotion = require('../models/promotion')
const { SellerEvidenceFile } = require('../models/sellerEvidenceFile')
const AuditLog = require('../models/auditLog')
const ListingReport = require('../models/listingReport')
const email = require('../utils/email')

const response = () => ({
  statusCode: 200,
  cookies: [],
  status(code) { this.statusCode = code; return this },
  json(body) { this.body = body; return this },
  clearCookie(name) { this.cookies.push(name) },
})

const query = value => ({
  select: async () => value,
  session: async () => value,
  then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
})

test('deletion needs a fresh email code from the requesting session and removes seller access atomically', async t => {
  const account = { _id: 'account', email: 'seller@example.test', isEmailVerified: true, isSeller: true }
  const req = { user: account, authSessionId: 'current-session', body: {} }
  const transaction = {}
  const deliver = t.mock.method(email, 'sendOtpEmail', async () => {})
  const { startAccountDeletion, confirmAccountDeletion } = require('../services/accountDeletion')
  let challenge
  let exists = true
  let outstanding = false

  t.mock.method(Order, 'exists', () => query(outstanding))
  t.mock.method(Promotion, 'exists', () => query(false))
  t.mock.method(ListingReport, 'exists', () => query(false))
  t.mock.method(ListingReport.FraudCase, 'exists', () => query(false))
  t.mock.method(User, 'findOneAndUpdate', (filter, update) => {
    assert.equal(filter.email, account.email)
    assert.equal(filter.authSessions.$elemMatch.sessionId, req.authSessionId)
    challenge = update.$set.accountDeletionChallenge
    return query(account)
  })
  t.mock.method(User, 'findById', () => query(exists ? { ...account, accountDeletionChallenge: challenge } : null))
  t.mock.method(User, 'findOne', filter => {
    assert.equal(filter['accountDeletionChallenge.codeHash'], challenge.codeHash)
    assert.equal(filter['accountDeletionChallenge.sessionId'], req.authSessionId)
    return query(exists ? account : null)
  })
  const incorrect = t.mock.method(User, 'updateOne', async () => ({}))
  const deleted = t.mock.method(User, 'deleteOne', async (_filter, options) => {
    assert.equal(options.session, transaction)
    exists = false
    return { deletedCount: 1 }
  })
  const closeListings = t.mock.method(Product, 'updateMany', async () => ({}))
  const closeDrafts = t.mock.method(Promotion, 'updateMany', async () => ({}))
  const deleteEvidence = t.mock.method(SellerEvidenceFile, 'deleteMany', async (filter, options) => {
    assert.deepEqual(filter, { seller: account._id })
    assert.equal(options.session, transaction)
  })
  t.mock.method(User.db, 'transaction', handler => handler(transaction))
  t.mock.method(AuditLog, 'create', async () => ({}))

  const started = response()
  await startAccountDeletion(req, started)
  assert.equal(started.statusCode, 200)
  const [{ code, to, purpose }] = deliver.mock.calls[0].arguments
  assert.equal(to, account.email)
  assert.equal(purpose, 'delete-account')
  assert.notEqual(challenge.codeHash, code)
  assert.ok(!JSON.stringify(started.body).includes(code))

  const wrongSession = response()
  await confirmAccountDeletion({ ...req, authSessionId: 'other-session', body: { otp: code } }, wrongSession)
  assert.equal(wrongSession.statusCode, 400)
  assert.equal(deleted.mock.callCount(), 0)

  const wrongCode = response()
  await confirmAccountDeletion({ ...req, body: { otp: code === '123456' ? '123457' : '123456' } }, wrongCode)
  assert.equal(wrongCode.statusCode, 400)
  assert.equal(incorrect.mock.callCount(), 1)

  outstanding = true
  const blocked = response()
  await confirmAccountDeletion({ ...req, body: { otp: code } }, blocked)
  assert.equal(blocked.statusCode, 409)
  assert.equal(deleted.mock.callCount(), 0)

  outstanding = false
  const success = response()
  await confirmAccountDeletion({ ...req, body: { otp: code } }, success)
  assert.equal(success.statusCode, 200)
  assert.equal(success.cookies.length, 3)
  assert.equal(deleted.mock.callCount(), 1)
  assert.equal(closeListings.mock.callCount(), 1)
  assert.equal(closeDrafts.mock.callCount(), 1)
  assert.equal(deleteEvidence.mock.callCount(), 1)

  const replay = response()
  await confirmAccountDeletion({ ...req, body: { otp: code } }, replay)
  assert.equal(replay.statusCode, 400)
  assert.equal(deleted.mock.callCount(), 1)
})
