const sharp = require('sharp')

const colourDistance = (pixels, offset, colour) => Math.max(
  Math.abs(pixels[offset] - colour[0]),
  Math.abs(pixels[offset + 1] - colour[1]),
  Math.abs(pixels[offset + 2] - colour[2])
)

// Only mask a visibly distinct subject on a consistent, connected backdrop.
// The provider handles scenes, patterned backgrounds and edge-to-edge products.
const removePlainProductBackground = async (image) => {
  const { data, info } = await sharp(image)
    .resize({ width: 760, height: 760, fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const { width, height } = info
  if (width < 40 || height < 40) return null

  const last = width * height - 1
  const border = []
  for (let x = 0; x < width; x++) border.push(x, last - x)
  for (let y = 1; y < height - 1; y++) border.push(y * width, y * width + width - 1)

  const centreColour = [0, 1, 2].map(channel => {
    const values = border.map(pixel => data[pixel * 4 + channel]).sort((a, b) => a - b)
    return values[Math.floor(values.length / 2)]
  })
  if (border.some(pixel => colourDistance(data, pixel * 4, centreColour) > 24)) return null

  const background = new Uint8Array(width * height)
  const queue = new Uint32Array(width * height)
  let next = 0
  let length = 0
  const enqueue = (pixel) => {
    if (background[pixel] || colourDistance(data, pixel * 4, centreColour) > 27) return
    background[pixel] = 1
    queue[length++] = pixel
  }

  for (const pixel of border) enqueue(pixel)
  while (next < length) {
    const pixel = queue[next++]
    const x = pixel % width
    if (x > 0) enqueue(pixel - 1)
    if (x < width - 1) enqueue(pixel + 1)
    if (pixel >= width) enqueue(pixel - width)
    if (pixel <= last - width) enqueue(pixel + width)
  }
  const foreground = 1 - length / background.length
  if (foreground < 0.06 || foreground > 0.82) return null

  let strongForeground = 0
  for (let i = 0; i < background.length; i++) {
    if (background[i]) data[i * 4 + 3] = 0
    else if (colourDistance(data, i * 4, centreColour) > 65) strongForeground++
  }
  if (strongForeground < (background.length - length) * 0.65) return null

  return sharp(data, { raw: { width, height, channels: 4 } }).webp({ quality: 92 }).toBuffer()
}

module.exports = { removePlainProductBackground }
