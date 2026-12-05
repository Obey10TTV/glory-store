const mongoose = require('mongoose')

// Leave room for metadata under MongoDB's 16 MB document limit.
const MAX_SELLER_EVIDENCE_BYTES = 12 * 1024 * 1024
const databaseEvidenceId = (reference = '') => /^mongo:([a-f0-9]{24})$/.exec(reference)?.[1] || null

const sellerEvidenceFileSchema = new mongoose.Schema({
  seller: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  content: { type: Buffer, required: true, select: false },
}, { timestamps: true })

module.exports = {
  SellerEvidenceFile: mongoose.model('SellerEvidenceFile', sellerEvidenceFileSchema),
  MAX_SELLER_EVIDENCE_BYTES,
  databaseEvidenceId
}
