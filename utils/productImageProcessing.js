const PRODUCT_IMAGE_BACKGROUNDS = ['white', 'black', 'berry']

const IMAGE_PROFILES = {
  thumbnail: { width: 320, height: 320, quality: 'auto:good' },
  card: { width: 640, height: 800, quality: 'auto:good' },
  detail: { width: 1120, height: 1120, quality: 'auto:best' },
  highResolution: { width: 1800, height: 1800, quality: 'auto:best' }
}

const isOwnedProductImage = (publicId, userId) => (
  typeof publicId === 'string'
  && publicId.startsWith(`glory-store/products/${userId}/`)
)
const isTransparentProductSource = (publicId) => /^glory-store\/products\/[^/]+\/cutouts\/[^/]+$/.test(publicId)

const deriveProductCutoutId = (sourcePublicId) => {
  const match = /^((?:glory-store\/products\/)[\w-]+)\/([\w-]+)$/.exec(sourcePublicId)
  return match ? `${match[1]}/cutouts/${match[2]}` : ''
}

const matchesProductImageSource = (originalImageUrl, sourcePublicId, cloudName) => {
  try {
    const url = new URL(originalImageUrl)
    const path = decodeURIComponent(url.pathname)
    const dot = path.lastIndexOf('.')
    return url.protocol === 'https:'
      && url.hostname === 'res.cloudinary.com'
      && (!cloudName || path.startsWith(`/${cloudName}/image/upload/`))
      && /\.(?:jpe?g|png|webp)$/i.test(path)
      && path.slice(0, dot).endsWith(`/${sourcePublicId}`)
  } catch {
    return false
  }
}

const buildTransformation = ({ width, height }, removeBackground = true) => [
  ...(removeBackground ? [{ effect: 'background_removal' }] : []),
  { effect: 'trim' },
  // The first frame deliberately leaves a 5% margin, then the second gives
  // every delivery size a consistent transparent canvas around the product.
  { width: Math.round(width * 0.9), height: Math.round(height * 0.9), crop: 'pad', background: 'transparent', gravity: 'center' },
  { width, height, crop: 'pad', background: 'transparent', gravity: 'center' }
]

const buildProcessingUrls = (cloudinary, publicId) => {
  const urlFor = (profile) => cloudinary.url(publicId, {
    secure: true,
    resource_type: 'image',
    transformation: buildTransformation(profile, !isTransparentProductSource(publicId)),
    fetch_format: 'webp',
    quality: profile.quality
  })

  return {
    processedImageUrl: urlFor(IMAGE_PROFILES.detail),
    thumbnailImageUrl: urlFor(IMAGE_PROFILES.thumbnail),
    cardImageUrl: urlFor(IMAGE_PROFILES.card),
    highResolutionImageUrl: urlFor(IMAGE_PROFILES.highResolution)
  }
}

const buildEagerTransformations = (publicId = '') => Object.values(IMAGE_PROFILES).map((profile) => ({
  transformation: buildTransformation(profile, !isTransparentProductSource(publicId)),
  fetch_format: 'webp',
  quality: profile.quality
}))

const buildImageProcessingRecord = (cloudinary, {
  originalImageUrl,
  sourcePublicId,
  cutoutPublicId = '',
  presentationBackground = 'white',
  useProcessedImage = true,
  processingStatus = 'processing',
  processingError = ''
}) => {
  const pairedCutout = cutoutPublicId && cutoutPublicId === deriveProductCutoutId(sourcePublicId) ? cutoutPublicId : ''
  const deliveryId = pairedCutout || sourcePublicId
  const isCutout = isTransparentProductSource(deliveryId)
  return {
    originalImageUrl,
    sourcePublicId,
    cutoutPublicId: pairedCutout,
    ...buildProcessingUrls(cloudinary, deliveryId),
    backgroundRemoved: isCutout,
    processingStatus: isCutout && processingStatus !== 'failed' ? 'completed' : processingStatus,
    processingError,
    useProcessedImage,
    presentationBackground: PRODUCT_IMAGE_BACKGROUNDS.includes(presentationBackground)
      ? presentationBackground
      : 'white'
  }
}

const prepareProductImageProcessing = (cloudinary, value, { originalImageUrl, userId, isAdmin = false }) => {
  const sourcePublicId = String(value?.sourcePublicId || '').trim()
  const presentationBackground = value?.presentationBackground
  const useProcessedImage = value?.useProcessedImage !== false

  const cloudName = cloudinary.config?.()?.cloud_name
  if (!sourcePublicId || !matchesProductImageSource(originalImageUrl, sourcePublicId, cloudName) || (!isAdmin && !isOwnedProductImage(sourcePublicId, userId))) {
    return {
      originalImageUrl,
      processedImageUrl: '',
      thumbnailImageUrl: '',
      cardImageUrl: '',
      highResolutionImageUrl: '',
      sourcePublicId: '',
      backgroundRemoved: false,
      processingStatus: 'not_requested',
      processingError: '',
      useProcessedImage: false,
      presentationBackground: PRODUCT_IMAGE_BACKGROUNDS.includes(presentationBackground)
        ? presentationBackground
        : 'white'
    }
  }

  return buildImageProcessingRecord(cloudinary, {
    originalImageUrl,
    sourcePublicId,
    cutoutPublicId: String(value?.cutoutPublicId || ''),
    presentationBackground,
    useProcessedImage,
    processingStatus: value?.processingStatus === 'failed' ? 'failed' : 'processing',
    processingError: value?.processingStatus === 'failed'
      ? String(value?.processingError || 'Glory Optimised could not be prepared.').slice(0, 240)
      : ''
  })
}

const isStockProductImage = (url) => {
  try {
    return new URL(url).hostname.toLowerCase() === 'images.pexels.com'
  } catch {
    return false
  }
}

const prepareGalleryImageProcessing = (cloudinary, images, records, owner) => {
  const byOriginal = new Map((records || [])
    .filter(record => record?.originalImageUrl && record.sourcePublicId)
    .map(record => [record.originalImageUrl, record]))

  return [...new Set(images || [])].flatMap(originalImageUrl => {
    const record = byOriginal.get(originalImageUrl)
    if (!record) return []
    const prepared = prepareProductImageProcessing(cloudinary, {
      sourcePublicId: record.sourcePublicId,
      cutoutPublicId: record.cutoutPublicId,
      processingStatus: record.processingStatus,
      processingError: record.processingError,
    }, { ...owner, originalImageUrl })
    return prepared.sourcePublicId ? [prepared] : []
  })
}

const withoutStockProductImages = (product) => {
  const fields = product.toJSON ? product.toJSON() : product
  const publicFields = { ...fields }
  const stockPrimary = isStockProductImage(fields.image)
  const stockSource = isStockProductImage(fields.imageProcessing?.originalImageUrl)
  if (stockPrimary) publicFields.image = ''
  if (stockPrimary || stockSource) delete publicFields.imageProcessing
  if (fields.images) publicFields.images = fields.images.filter(url => !isStockProductImage(url))
  if (fields.galleryImageProcessing) {
    publicFields.galleryImageProcessing = fields.galleryImageProcessing.filter(record =>
      publicFields.images?.includes(record.originalImageUrl))
  }
  if (fields.variants) publicFields.variants = fields.variants.map(variant => (
    isStockProductImage(variant.image) ? { ...variant, image: '' } : variant
  ))
  return publicFields
}

module.exports = {
  PRODUCT_IMAGE_BACKGROUNDS,
  buildEagerTransformations,
  buildImageProcessingRecord,
  deriveProductCutoutId,
  isOwnedProductImage,
  prepareProductImageProcessing,
  prepareGalleryImageProcessing,
  isStockProductImage,
  withoutStockProductImages
}
