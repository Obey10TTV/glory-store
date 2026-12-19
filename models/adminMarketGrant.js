const mongoose = require('mongoose')
const { administrativeMarketCodes, regionalRoles } = require('../services/regionalOperations')

const adminMarketGrantSchema = new mongoose.Schema({
  account: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  approvedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    validate: {
      validator(value) { return String(value) !== String(this.account) },
      message: 'A privilege grant requires a different approver'
    }
  },
  role: { type: String, enum: regionalRoles, required: true },
  marketCode: { type: String, enum: administrativeMarketCodes, required: true },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date, default: null }
}, { timestamps: true })

adminMarketGrantSchema.index({ account: 1, role: 1, marketCode: 1 }, { unique: true })

module.exports = mongoose.model('AdminMarketGrant', adminMarketGrantSchema)
