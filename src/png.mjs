// 最小 PNG 解码器（无第三方依赖）：只为解 FreeModel 的拼图验证码。
// 支持 bit depth 8 的 color type 0/2/3/4/6（灰度 / RGB / 调色板 / 灰度+alpha / RGBA），
// 以及 filter 0-4 的扫描线还原。freemodel.in 的 bg/piece 是 PHP GD 生成的 PNG。

import { inflateSync } from "node:zlib"

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

export function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error("不是 PNG")

  let pos = 8
  let width = 0
  let height = 0
  let bitDepth = 8
  let colorType = 6
  let palette = null
  let trns = null
  const idat = []

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString("ascii", pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len

    if (type === "IHDR") {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      if (data[12] !== 0) throw new Error("不支持隔行 PNG")
    } else if (type === "PLTE") {
      palette = Buffer.from(data)
    } else if (type === "tRNS") {
      trns = Buffer.from(data)
    } else if (type === "IDAT") {
      idat.push(Buffer.from(data))
    } else if (type === "IEND") {
      break
    }
  }

  if (!width || !height) throw new Error("PNG 缺 IHDR")
  if (bitDepth !== 8) throw new Error(`不支持 bit depth ${bitDepth}`)

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]
  if (!channels) throw new Error(`不支持 color type ${colorType}`)

  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const out = new Uint8Array(width * height * 4)
  const prev = new Uint8Array(stride)
  const line = new Uint8Array(stride)

  let rp = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[rp]
    rp += 1
    for (let i = 0; i < stride; i += 1) line[i] = raw[rp + i]
    rp += stride

    if (filter === 1) {
      for (let i = channels; i < stride; i += 1) line[i] = (line[i] + line[i - channels]) & 0xff
    } else if (filter === 2) {
      for (let i = 0; i < stride; i += 1) line[i] = (line[i] + prev[i]) & 0xff
    } else if (filter === 3) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= channels ? line[i - channels] : 0
        line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xff
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= channels ? line[i - channels] : 0
        const upLeft = i >= channels ? prev[i - channels] : 0
        line[i] = (line[i] + paeth(left, prev[i], upLeft)) & 0xff
      }
    }

    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4
      const i = x * channels
      if (colorType === 6) {
        out[o] = line[i]; out[o + 1] = line[i + 1]; out[o + 2] = line[i + 2]; out[o + 3] = line[i + 3]
      } else if (colorType === 2) {
        out[o] = line[i]; out[o + 1] = line[i + 1]; out[o + 2] = line[i + 2]; out[o + 3] = 255
      } else if (colorType === 0) {
        const g = line[i]
        out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = 255
      } else if (colorType === 4) {
        const g = line[i]
        out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = line[i + 1]
      } else if (colorType === 3) {
        const idx = line[i]
        const p = palette && idx * 3 + 2 < palette.length ? idx * 3 : 0
        out[o] = palette ? palette[p] : 0
        out[o + 1] = palette ? palette[p + 1] : 0
        out[o + 2] = palette ? palette[p + 2] : 0
        out[o + 3] = trns && idx < trns.length ? trns[idx] : 255
      }
    }

    prev.set(line)
  }

  return { width, height, data: out, channels }
}

// dataURL -> PNG buffer
export function dataUrlToBuffer(s) {
  const str = String(s ?? "")
  const comma = str.indexOf(",")
  const b64 = comma >= 0 ? str.slice(comma + 1) : str
  return Buffer.from(b64, "base64")
}
