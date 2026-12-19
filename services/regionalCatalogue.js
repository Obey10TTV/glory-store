const { createHash } = require('node:crypto')
const { Types } = require('mongoose')
const Product = require('../models/product')
const { BEAUTY_CATEGORIES } = require('../utils/catalogTaxonomy')

const sourceSeller = '69f6519a6efcb502588bae45'
// The Glory launch catalogue has fixed source IDs. Independent seller listings stay in their own market.
const launchTypes = new Map([
  ['19', 'Skincare', 'Serum'],
  ['1a', 'Skincare', 'Face Oil'],
  ['1b', 'Skincare', 'SPF'],
  ['1c', 'Skincare', 'Moisturiser'],
  ['1d', 'Skincare', 'Spot Treatment'],
  ['1e', 'Skincare', 'Cleanser'],
  ['1f', 'Haircare', 'Hair Oil'],
  ['20', 'Haircare', 'Hair Mask'],
  ['21', 'Haircare', 'Hair Oil'],
  ['22', 'Haircare', 'Styling Product'],
  ['23', 'Makeup', 'Lip Gloss'],
  ['24', 'Makeup', 'Foundation'],
  ['25', 'Makeup', 'Lipstick'],
  ['26', 'Makeup', 'Highlighter'],
  ['27', 'Body Care', 'Body Cream'],
  ['28', 'Body Care', 'Body Scrub'],
  ['29', 'Body Care', 'Body Lotion'],
  ['2a', 'Nails', 'Gel Polish'],
  ['2b', 'Nails', 'Nail Treatment'],
  ['2c', 'Lashes', 'Strip Lashes'],
  ['2d', 'Lashes', 'Magnetic Lashes'],
  ['2e', 'Fragrance', 'Perfume'],
  ['2f', 'Fragrance', 'Fragrance Mist'],
  ['32', 'Body Liquid', 'Body Wash'],
  ['33', 'Body Liquid', 'Shower Gel'],
  ['34', 'Tools & Accessories', 'Gua Sha & Face Rollers'],
  ['35', 'Tools & Accessories', 'Brush']
].map(([suffix, category, productType]) => [
  `6a1aec0cfab7706bebb46e${suffix}`, { category, productType },
]))
const sourceIds = [...launchTypes.keys()]
const nigeriaPreviewTypes = new Set(['Gua Sha & Face Rollers', 'Brush'])

// Bank of Canada indicative rates for 2026-11-27. Preview prices are rounded to minor units.
const previewMarkets = [
  { marketCode: 'US', currency: 'USD', rate: 1.8669 / 1.4247 },
  { marketCode: 'CA', currency: 'CAD', rate: 1.8669 },
  { marketCode: 'NG', currency: 'NGN' }
]

const previewId = (sourceId, marketCode) => new Types.ObjectId(
  createHash('sha256').update(`glory-catalogue-preview:${sourceId}:${marketCode}`).digest('hex').slice(0, 24)
)

const previewOperation = (source, { marketCode, currency, rate }) => {
  const convert = amount => rate ? Math.round(amount * rate * 100) / 100 : null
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
            ...(rate && { price: convert(variant.price ?? source.price) }),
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
  const findSources = () => Product.find({
    _id: { $in: sourceIds },
    seller: sourceSeller,
    marketCode: 'GB',
    currency: 'GBP',
    approvalStatus: 'approved',
    planVisibilityStatus: { $ne: 'paused' },
    category: { $in: BEAUTY_CATEGORIES }
  }).lean()

  let sources = await findSources()
  const missingTypes = sources.flatMap(source => {
    const match = launchTypes.get(String(source._id))
    if (source.productType || match?.category !== source.category) return []
    return [{
      updateOne: {
        filter: { _id: source._id, seller: sourceSeller, marketCode: 'GB', category: source.category, productType: { $in: [null, ''] } },
        update: { $set: { productType: match.productType } },
      }
    }]
  })
  if (missingTypes.length) {
    await Product.bulkWrite(missingTypes)
    sources = await findSources()
  }

  const nigeriaSources = sources.filter(source => {
    const original = launchTypes.get(String(source._id))
    return original?.category === 'Tools & Accessories' && source.category === original.category
      && source.productType === original.productType && nigeriaPreviewTypes.has(original.productType)
  })
  const operations = previewMarkets.flatMap(market => {
    const marketSources = market.marketCode === 'NG' ? nigeriaSources : sources
    return marketSources.map(source => previewOperation(source, market))
  })
  if (operations.length) await Product.bulkWrite(operations)

  await Promise.all([
    Product.updateMany({
      marketCode: { $in: ['US', 'CA'] },
      catalogueReferenceId: { $in: sourceIds, $nin: sources.map(source => source._id) }
    }, { $set: { planVisibilityStatus: 'paused' } }),
    Product.updateMany({
      marketCode: 'NG',
      catalogueReferenceId: { $in: sourceIds, $nin: nigeriaSources.map(source => source._id) }
    }, { $set: { planVisibilityStatus: 'paused' } })
  ])
}

module.exports = { syncRegionalCatalogue }
