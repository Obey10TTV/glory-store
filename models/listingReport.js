const mongoose = require('mongoose')

const fraudReasons = ['counterfeit', 'suspected_scam', 'payment_fraud']

const listingReportSchema = new mongoose.Schema({
  reporter: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  listing: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  reason: {
    type: String,
    enum: ['counterfeit', 'unsafe_product', 'misleading_listing', 'suspected_scam', 'prohibited_item', 'stolen_content', 'other', 'payment_fraud'],
    required: true
  },
  detail: { type: String, trim: true, maxlength: 1200, default: '' },
  status: {
    type: String,
    enum: ['received', 'in_review', 'actioned', 'dismissed'],
    default: 'received',
    index: true
  },
  priority: {
    type: String,
    enum: ['critical', 'high', 'standard'],
    default: 'standard',
    index: true
  },
  triageDueAt: { type: Date, index: true },
  resolutionDueAt: { type: Date, index: true },
  firstReviewedAt: Date,
  adminNote: { type: String, trim: true, maxlength: 1200, default: '', select: false },
  reviewedAt: Date,
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  evidence: { type: mongoose.Schema.Types.Mixed, select: false },
  evidenceReviewAt: Date
}, { timestamps: true })

listingReportSchema.index({ reporter: 1, listing: 1 }, { unique: true })
listingReportSchema.index({ status: 1, createdAt: -1 })
listingReportSchema.index({ status: 1, priority: 1, triageDueAt: 1 })

const fraudCaseSchema = listingReportSchema.clone()
fraudCaseSchema.removeIndex({ reporter: 1, listing: 1 })
fraudCaseSchema.add({
  conversation: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', required: true },
  reportedAccount: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  reportedRole: { type: String, enum: ['buyer', 'seller'], required: true }
})
fraudCaseSchema.index({ reporter: 1, conversation: 1 }, { unique: true })

module.exports = mongoose.model('ListingReport', listingReportSchema)
module.exports.FraudCase = mongoose.model('FraudCase', fraudCaseSchema)
module.exports.fraudReasons = fraudReasons
