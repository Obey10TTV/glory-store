const test = require('node:test')
const assert = require('node:assert/strict')
const {
  buildImageProcessingRecord,
  buildEagerTransformations,
  isOwnedProductImage,
  prepareProductImageProcessing,
  withoutStockProductImages
} = require('../utils/productImageProcessing')

const cloudinary = {
  url: (publicId, options) => `https://images.example.test/${encodeURIComponent(publicId)}?width=${options.transformation.at(-1).width}`
}

test('product image processing keeps four responsive delivery profiles', () => {
  const record = buildImageProcessingRecord(cloudinary, {
    originalImageUrl: 'https://res.cloudinary.com/glory/image/upload/original.jpg',
    sourcePublicId: 'glory-store/products/seller-1/product-1'
  })

  assert.equal(record.originalImageUrl, 'https://res.cloudinary.com/glory/image/upload/original.jpg')
  assert.equal(record.processingStatus, 'processing')
  assert.equal(record.thumbnailImageUrl.endsWith('width=320'), true)
  assert.equal(record.cardImageUrl.endsWith('width=640'), true)
  assert.equal(record.processedImageUrl.endsWith('width=1120'), true)
  assert.equal(record.highResolutionImageUrl.endsWith('width=1800'), true)
})

test('seller image source ids are scoped to the uploading seller', () => {
  assert.equal(isOwnedProductImage('glory-store/products/seller-1/product-1', 'seller-1'), true)
  assert.equal(isOwnedProductImage('glory-store/products/seller-2/product-1', 'seller-1'), false)

  const record = prepareProductImageProcessing(cloudinary, {
    sourcePublicId: 'glory-store/products/seller-2/product-1',
    useProcessedImage: true
  }, {
    originalImageUrl: 'https://res.cloudinary.com/glory/image/upload/original.jpg',
    userId: 'seller-1'
  })

  assert.equal(record.processingStatus, 'not_requested')
  assert.equal(record.useProcessedImage, false)
  assert.equal(record.processedImageUrl, '')
})

test('product cutouts use WebP and must refer to the actual primary image upload', () => {
  const sourcePublicId = 'glory-store/products/seller-1/photo'
  const cloud = { ...cloudinary, config: () => ({ cloud_name: 'glory' }) }
  const cutout = prepareProductImageProcessing(cloud, { sourcePublicId }, {
    originalImageUrl: `https://res.cloudinary.com/glory/image/upload/v123/${sourcePublicId}.webp`,
    userId: 'seller-1'
  })
  assert.ok(cutout.cardImageUrl)
  const mismatched = prepareProductImageProcessing(cloud, { sourcePublicId }, {
    originalImageUrl: 'https://res.cloudinary.com/glory/image/upload/other.webp',
    userId: 'seller-1'
  })
  assert.equal(mismatched.cardImageUrl, '')
  for (const variant of buildEagerTransformations()) {
    assert.equal(variant.fetch_format, 'webp')
    assert.deepEqual(variant.transformation[1], { effect: 'trim' })
  }
})

test('public listing responses omit stock primary, gallery, variant and derived images', () => {
  const stock = 'https://images.pexels.com/photos/1/photo.jpg'
  const original = 'https://res.cloudinary.com/glory/image/upload/product.webp'
  const result = withoutStockProductImages({
    image: stock,
    images: [stock, original],
    variants: [{ name: 'Pink', image: stock }],
    imageProcessing: { originalImageUrl: stock, cardImageUrl: 'https://example.test/derived.webp' }
  })
  assert.equal(result.image, '')
  assert.equal(result.imageProcessing, undefined)
  assert.deepEqual(result.images, [original])
  assert.deepEqual(result.variants, [{ name: 'Pink', image: '' }])
})

test('an uploaded transparent cutout only needs resizing and transparent padding', () => {
  const sourcePublicId = 'glory-store/products/seller-1/cutouts/photo'
  const record = buildImageProcessingRecord(cloudinary, { sourcePublicId })
  assert.equal(record.processingStatus, 'completed')
  assert.equal(record.backgroundRemoved, true)
  assert.equal(buildEagerTransformations(sourcePublicId)[0].transformation[0].effect, 'trim')
})
