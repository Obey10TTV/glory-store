const { createHash } = require('node:crypto')
const { Types } = require('mongoose')
const Product = require('../models/product')
const { BEAUTY_CATEGORIES } = require('../utils/catalogTaxonomy')

const sourceSeller = '69f6519a6efcb502588bae45'
// The Glory launch catalogue has fixed source IDs. Independent seller listings stay in their own market.
const sourceIds = Array.from({ length: 27 }, (_, index) => index < 23 ? index + 0x19 : index + 0x1b)
  .map(suffix => `6a1aec0cfab7706bebb46e${suffix.toString(16)}`)

// Bank of Canada indicative rates for 2026-11-27. Preview prices are rounded to minor units.
const previewMarkets = [
  { marketCode: 'US', currency: 'USD', rate: 1.8669 / 1.4247 },
  { marketCode: 'CA', currency: 'CAD', rate: 1.8669 }
]

const previewId = (sourceId, marketCode) => new Types.ObjectId(
  createHash('sha256').update(`glory-catalogue-preview:${sourceId}:${marketCode}`).digest('hex').slice(0, 24)
)

const previewOperation = (source, { marketCode, currency, rate }) => {
  const convert = amount => Math.round(amount * rate * 100) / 100
  return {
    updateOne: {
      filter: { _id: previewId(source._id, marketCode), catalogueReferenceId: source._id },
      update: {
        $set: {
          name: source.name,
          brand: source.brand,
          category: source.category,
          productType: source.productType,
          ...(source.jewelleryMaterials?.length && { jewelleryMaterials: source.jewelleryMaterials }),
          description: source.description,
          size: source.size,
          ingredients: source.ingredients,
          howToUse: source.howToUse,
          keyBenefits: source.keyBenefits,
          image: source.image,
          images: source.images || [],
          imageProcessing: source.imageProcessing,
          galleryImageProcessing: source.galleryImageProcessing || [],
          variants: (source.variants || []).map(variant => ({
            name: variant.name,
            image: variant.image,
            price: convert(variant.price ?? source.price),
            countInStock: 0
          })),
          marketCode,
          currency,
          price: convert(source.price),
          countInStock: 0,
          approvalStatus: 'approved',
          planVisibilityStatus: 'visible'
        },
        $setOnInsert: { createdAt: source.createdAt }
      },
      upsert: true
    }
  }
}

const syncRegionalCatalogue = async () => {
  const sources = await Product.find({
    _id: { $in: sourceIds },
    seller: sourceSeller,
    marketCode: 'GB',
    currency: 'GBP',
    approvalStatus: 'approved',
    planVisibilityStatus: { $ne: 'paused' },
    category: { $in: BEAUTY_CATEGORIES }
  }).lean()
  if (sources.length) {
    await Product.bulkWrite(previewMarkets.flatMap(market => sources.map(source => previewOperation(source, market))))
  }
  await Product.updateMany({
    marketCode: { $in: previewMarkets.map(market => market.marketCode) },
    catalogueReferenceId: { $in: sourceIds, $nin: sources.map(source => source._id) }
  }, { $set: { planVisibilityStatus: 'paused' } })
}

module.exports = { syncRegionalCatalogue }
