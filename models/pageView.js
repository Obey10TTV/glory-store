const mongoose = require('mongoose')

const pageViewSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  day: { type: Date, required: true },
  page: { type: String, required: true },
  count: { type: Number, default: 0 }
}, { versionKey: false })

pageViewSchema.index({ day: 1 }, { expireAfterSeconds: 90 * 86400 })

module.exports = mongoose.model('PageView', pageViewSchema)
