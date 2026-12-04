const ListingReport = require('../models/listingReport')
const { FraudCase, fraudReasons } = ListingReport
const User = require('../models/user')

const openStatus = { $in: ['received', 'in_review'] }

const hasOpenFraudCase = async (accountId, session = null) => {
  const fraud = FraudCase.exists({ $or: [{ reportedAccount: accountId }, { reporter: accountId }], status: openStatus })
  const report = ListingReport.exists({ $or: [{ seller: accountId }, { reporter: accountId }], status: openStatus, reason: { $in: fraudReasons } })
  if (session) return Boolean(await fraud.session(session) || await report.session(session))
  const [caseRecord, listingReport] = await Promise.all([fraud, report])
  return Boolean(caseRecord || listingReport)
}

const captureFraudEvidence = async ({ sellerId, listing, conversation }) => {
  const seller = await User.findById(sellerId)
    .select('sellerProfile.brandName sellerProfile.storeName sellerProfile.identityVerification.status sellerProfile.identityVerification.verifiedAt +sellerProfile.identityVerification.sessionId')
    .lean()
  const identity = seller?.sellerProfile?.identityVerification
  return {
    sellerId: String(sellerId),
    storeName: seller?.sellerProfile?.storeName || seller?.sellerProfile?.brandName || '',
    verification: identity ? { status: identity.status, verifiedAt: identity.verifiedAt, reference: identity.sessionId } : undefined,
    listing: listing ? { name: listing.name, brand: listing.brand, price: listing.price, currency: listing.currency } : undefined,
    conversation: conversation ? {
      id: String(conversation._id),
      transactionStatus: conversation.transactionStatus,
      messages: conversation.messages.slice(-30).map(({ sender, body, sentAt }) => ({ sender, body, sentAt }))
    } : undefined
  }
}

module.exports = { captureFraudEvidence, hasOpenFraudCase }
