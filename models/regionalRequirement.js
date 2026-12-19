const mongoose = require('mongoose')
const { setupMarkets } = require('../services/regionalOperations')

const regionalRequirementSchema = new mongoose.Schema({
  marketCode: { type: String, enum: Object.keys(setupMarkets), required: true },
  key: { type: String, required: true },
  status: { type: String, enum: ['submitted', 'changes_requested', 'verified'], required: true },
  reference: { type: String, required: true, maxlength: 120 },
  submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  reviewNote: { type: String, maxlength: 500, default: '' },
  revision: { type: Number, required: true }
}, { timestamps: true })

regionalRequirementSchema.index({ marketCode: 1, key: 1 }, { unique: true })

module.exports = mongoose.model('RegionalRequirement', regionalRequirementSchema)
