const CATEGORY_PRODUCT_TYPES = Object.freeze({
  'Skincare': [
    'Cleanser',
    'Toner',
    'Serum',
    'Face Oil',
    'Spot Treatment',
    'Moisturiser',
    'Face Mask',
    'SPF',
    'Exfoliant',
    'Eye Care',
    'Lip Care',
    'Under-Eye Patches',
    'Pimple Patches',
    'Face Razor',
    'Other Skincare'
  ],
  'Haircare': [
    'Shampoo',
    'Conditioner',
    'Leave-in Conditioner',
    'Hair Oil',
    'Hair Mask',
    'Scalp Treatment',
    'Growth Serum',
    'Styling Product',
    'Heat Protectant',
    'Hair Colour',
    'Wig',
    'Hair Extensions',
    'Dry Shampoo',
    'Detangling Cream',
    'Hair Serum',
    'Hair Gel',
    'Hair Glue',
    'Hairbrush',
    'Detangling Brush',
    'Hair Dryer',
    'Flat Iron',
    'Microfibre Towel',
    'Satin Pillowcase',
    'Hair Bonnet',
    'Satin Hair Scarf',
    'Silk Hair Bonnet',
    'Silk Scarf',
    'Other Haircare'
  ],
  'Makeup': [
    'Foundation',
    'Concealer',
    'Powder',
    'Blush',
    'Bronzer',
    'Highlighter',
    'Eyeshadow',
    'Eyeliner',
    'Mascara',
    'Lipstick',
    'Lip Gloss',
    'Setting Spray',
    'Tinted Sunscreen',
    'Primer',
    'Contour',
    'Compact Powder',
    'Translucent Loose Powder',
    'Setting Powder',
    'Finishing Spray',
    'Eyebrow Pencil',
    'Eyebrow Gel',
    'Eyeshadow Primer',
    'Lip Liner',
    'Lip Oil',
    'Lip Balm',
    'Eyelash Curler',
    'Makeup Brush',
    'Makeup Sponge',
    'Other Makeup'
  ],
  'Nails': [
    'Nail Polish',
    'Gel Polish',
    'Nail Treatment',
    'Press-on Nails',
    'Nail Extension',
    'Nail Care Tool',
    'Nail Glue',
    'Nail Clipper',
    'UV/LED Nail Lamp',
    'Electric Nail Drill',
    'Nail Kit',
    'Hand Mask',
    'Foot Mask',
    'Foot Scrub',
    'Foot Cream',
    'Foot File',
    'Other Foot Care',
    'Other Nails'
  ],
  'Lashes': [
    'Strip Lashes',
    'Individual Lashes',
    'Lash Extension',
    'Lash Adhesive',
    'Lash Care',
    'Cluster Lashes',
    'Magnetic Lashes',
    'Other Lashes'
  ],
  'Body Care': [
    'Body Wash',
    'Body Lotion',
    'Body Butter',
    'Body Cream',
    'Body Scrub',
    'Deodorant',
    'Hand Care',
    'Face Wash',
    'Intimate Wash',
    'Bath Bomb',
    'Exfoliating Gloves',
    'Sunscreen',
    'Other Body Care'
  ],
  'Body Liquid': [
    'Body Wash',
    'Shower Gel',
    'Body Oil',
    'Body Mist',
    'Bath Oil',
    'Shower Oil',
    'Other Body Liquid'
  ],
  'Fragrance': [
    'Perfume',
    'Eau de Parfum',
    'Eau de Toilette',
    'Perfume Oil',
    'Fragrance Mist',
    'Gift Set',
    'Other Fragrance'
  ],
  Jewellery: [
    'Ring', 'Necklace', 'Chain', 'Bangle', 'Bracelet', 'Earring', 'Pendant', 'Anklet'
  ],
  'Scented Candles': [
    'Jar Candle',
    'Pillar Candle',
    'Wax Melt',
    'Candle Gift Set',
    'Other Home Fragrance'
  ],
  'Tools & Accessories': [
    'Brush',
    'Comb',
    'Applicator',
    'Beauty Device',
    'Gua Sha & Face Rollers',
    'Storage',
    'Hair Tool',
    'Other Tool'
  ]
})

const productTypeAliases = Object.freeze({
  Haircare: {
    conditioners: 'Conditioner',
    shampoo: 'Shampoo',
    shampoos: 'Shampoo',
    'leave in conditioner': 'Leave-in Conditioner',
    'leave-in': 'Leave-in Conditioner',
    'hair oils': 'Hair Oil',
    'hair masks': 'Hair Mask',
    'growth serums': 'Growth Serum',
    'heat protectants': 'Heat Protectant'
  },
  Skincare: {
    moisturizers: 'Moisturiser',
    moisturizer: 'Moisturiser',
    'face masks': 'Face Mask',
    sunscreens: 'SPF',
    sunscreen: 'SPF',
    exfoliants: 'Exfoliant',
    cleansers: 'Cleanser',
    serums: 'Serum'
  },
  Makeup: {
    lipsticks: 'Lipstick',
    'lip glosses': 'Lip Gloss',
    foundations: 'Foundation',
    concealers: 'Concealer'
  },
  'Tools & Accessories': {
    brush: 'Brush',
    brushes: 'Brush',
    comb: 'Comb',
    combs: 'Comb'
  }
})

const JEWELLERY_MATERIALS = Object.freeze([
  'solid-gold', 'gold-plated', 'sterling-silver', 'silver-plated',
  'natural-diamond', 'lab-grown-diamond', 'gemstone', 'other'
])

const materialFilters = Object.freeze({
  ...Object.fromEntries(JEWELLERY_MATERIALS.map(material => [material, [material]])),
  diamond: ['natural-diamond', 'lab-grown-diamond']
})

const getJewelleryMaterialFilter = value => (
  typeof value === 'string' && Object.hasOwn(materialFilters, value) ? materialFilters[value] : []
)

const normalizeKey = (value = '') => String(value)
  .trim()
  .toLowerCase()
  .replace(/[–—-]/g, ' ')
  .replace(/\s+/g, ' ')

const getProductTypes = (category) => CATEGORY_PRODUCT_TYPES[String(category || '').trim()] || []
const BEAUTY_CATEGORIES = Object.freeze(Object.keys(CATEGORY_PRODUCT_TYPES).filter(category => category !== 'Scented Candles'))

const canonicalizeProductType = (category, productType) => {
  const value = String(productType || '').trim()
  const types = getProductTypes(category)
  if (!value || !types.length) return ''

  const exact = types.find((type) => normalizeKey(type) === normalizeKey(value))
  if (exact) return exact

  return productTypeAliases[String(category || '').trim()]?.[normalizeKey(value)] || ''
}

const isValidProductType = (category, productType) => (
  Boolean(canonicalizeProductType(category, productType))
)

const nonCosmeticTypes = {
  'Skincare': [
    'Face Razor'
  ],
  'Haircare': [
    'Hairbrush',
    'Detangling Brush',
    'Hair Dryer',
    'Flat Iron',
    'Microfibre Towel',
    'Satin Pillowcase',
    'Hair Bonnet',
    'Satin Hair Scarf',
    'Silk Hair Bonnet',
    'Silk Scarf'
  ],
  'Makeup': [
    'Eyelash Curler',
    'Makeup Brush',
    'Makeup Sponge'
  ],
  'Nails': [
    'Nail Clipper',
    'UV/LED Nail Lamp',
    'Electric Nail Drill',
    'Foot File'
  ],
  'Body Care': [
    'Exfoliating Gloves'
  ]
}

const isCosmeticsCategory = (category, productType) => (
  !['Scented Candles', 'Tools & Accessories', 'Jewellery'].includes(category)
  && !nonCosmeticTypes[category]?.includes(canonicalizeProductType(category, productType))
)

module.exports = {
  BEAUTY_CATEGORIES,
  JEWELLERY_MATERIALS,
  getJewelleryMaterialFilter,
  CATEGORY_PRODUCT_TYPES,
  canonicalizeProductType,
  getProductTypes,
  isCosmeticsCategory,
  isValidProductType
}
