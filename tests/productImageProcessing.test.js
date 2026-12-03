const test = require('node:test')
const assert = require('node:assert/strict')
const { validationResult } = require('express-validator')
const { validateProduct } = require('../middleware/security')
const {
  buildImageProcessingRecord,
  buildEagerTransformations,
  isOwnedProductImage,
  prepareProductImageProcessing,
  prepareGalleryImageProcessing,
  withoutStockProductImages
} = require('../utils/productImageProcessing')

test('listing validation requires three different product photos including the main photo', async () => {
  const photo = angle => `https://res.cloudinary.com/glory/image/upload/${angle}.webp`
  const checkPhotos = async images => {
    const req = { body: { image: photo('front'), images } }
    for (const validate of validateProduct) await validate.run(req)
    return validationResult(req).array().filter(error => error.path === 'images')
  }

  assert.equal((await checkPhotos([photo('back')])).length, 1)
  assert.equal((await checkPhotos([photo('back'), photo('back')])).length, 1)
  assert.equal((await checkPhotos([photo('front') + '#main', photo('side')])).length, 1)
  assert.deepEqual(await checkPhotos([photo('back'), photo('side')]), [])
  assert.deepEqual(await checkPhotos([photo('back'), photo('side'), photo('label')]), [])
  assert.equal((await checkPhotos(Array.from({ length: 7 }, (_, index) => photo(index)))).length, 1)
})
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

test('main and gallery uploads produce real transparent cutouts and retain the originals', async (t) => {
  const { Writable } = require('node:stream')
  const express = require('express')
  const sharp = require('sharp')
  const cloud = require('cloudinary').v2
  const uploads = []
  t.mock.method(cloud.uploader, 'upload_stream', (options, callback) => {
    const chunks = []
    return new Writable({
      write(chunk, encoding, next) {
        chunks.push(chunk)
        next()
      },
      final(next) {
        const publicId = options.public_id
        uploads.push({ publicId, data: Buffer.concat(chunks) })
        callback(null, {
          public_id: publicId,
          secure_url: 'https://res.cloudinary.com/test/image/upload/v1/' + publicId + '.webp',
        })
        next()
      },
    })
  })
  t.mock.method(cloud.uploader, 'explicit', async () => {})
  t.mock.method(cloud, 'url', (publicId) => 'https://res.cloudinary.com/test/image/upload/' + publicId)
  const upload = require('../routes/uploadRoutes').stack.find(layer => layer.route?.path === '/')
  const app = express()
  app.post('/', (req, res, next) => {
    req.user = { _id: 'seller-1', isSeller: true }
    upload.route.stack.at(-1).handle(req, res, next)
  })
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  t.after(() => server.close())
  const product = Buffer.from('<svg width="200" height="200"><rect width="200" height="200" fill="#fff"/><rect x="68" y="46" width="63" height="121" rx="8" fill="#731a39"/></svg>')
  const photo = await sharp(product).png().toBuffer()
  for (const purpose of ['product_primary', 'product_gallery']) {
    uploads.length = 0
    const form = new FormData()
    form.append('image', new Blob([photo], { type: 'image/png' }), 'product.png')
    form.append('purpose', purpose)
    const response = await fetch('http://127.0.0.1:' + server.address().port, { method: 'POST', body: form })
    assert.equal(response.status, 200)
    const { imageProcessing, url } = await response.json()
    assert.equal(uploads.length, 2)
    assert.equal(cloud.uploader.explicit.mock.callCount(), 0)
    assert.equal(imageProcessing.sourcePublicId, uploads[0].publicId)
    assert.equal(imageProcessing.cutoutPublicId, uploads[1].publicId)
    assert.equal(imageProcessing.originalImageUrl, url)
    assert.equal(imageProcessing.processingStatus, 'completed')
    assert.equal(imageProcessing.backgroundRemoved, true)

    const pixels = await sharp(uploads[1].data).raw().toBuffer()
    assert.equal((await sharp(uploads[0].data).metadata()).hasAlpha, false)
    assert.equal(pixels[3], 0)
    const centre = (100 * 200 + 100) * 4
    assert.equal(pixels[centre + 3], 255)
    assert.ok(pixels[centre] > pixels[centre + 1])

    const persisted = prepareProductImageProcessing(cloudinary, imageProcessing, {
      originalImageUrl: url, userId: 'seller-1'
    })
    assert.equal(persisted.cutoutPublicId, uploads[1].publicId)
    const mismatched = prepareProductImageProcessing(cloudinary, { ...imageProcessing, cutoutPublicId: 'glory-store/products/seller-2/cutouts/photo' }, {
      originalImageUrl: url, userId: 'seller-1'
    })
    assert.equal(mismatched.cutoutPublicId, '')
    if (purpose === 'product_gallery') {
      const gallery = prepareGalleryImageProcessing(cloudinary, [url], [imageProcessing], { userId: 'seller-1' })
      assert.equal(gallery[0].cutoutPublicId, uploads[1].publicId)
      assert.equal(gallery[0].originalImageUrl, url)
      assert.deepEqual(prepareGalleryImageProcessing(cloudinary, [url], [imageProcessing], { userId: 'seller-2' }), [])
      assert.deepEqual(prepareGalleryImageProcessing(cloudinary, [], [imageProcessing], { userId: 'seller-1' }), [])
    }
  }
})

test('masking a cluttered background is deferred to the provider', async () => {
  const sharp = require('sharp')
  const { removePlainProductBackground } = require('../utils/plainProductBackground')
  const picture = Buffer.from('<svg width="160" height="160"><rect width="160" height="160" fill="#eee"/><rect width="80" height="160" fill="#393322"/><circle cx="80" cy="80" r="35" fill="#97347a"/></svg>')
  assert.equal(await removePlainProductBackground(await sharp(picture).png().toBuffer()), null)
})
