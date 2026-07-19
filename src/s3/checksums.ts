import { Crc64Nvme } from '@aws-sdk/crc64-nvme'

export class Crc32Checksum {
  private value = 0xffffffff

  update(bytes: Uint8Array): void {
    this.value = updateCrc32(this.value, bytes)
  }

  digestBase64(): string {
    const digest = Buffer.allocUnsafe(4)
    digest.writeUInt32BE((this.value ^ 0xffffffff) >>> 0)
    return digest.toString('base64')
  }
}

export class Crc64NvmeChecksum {
  private readonly checksum = new Crc64Nvme()

  update(bytes: Uint8Array): void {
    this.checksum.update(bytes)
  }

  async digestBase64(): Promise<string> {
    return Buffer.from(await this.checksum.digest()).toString('base64')
  }
}

export function crc32Base64(bytes: Uint8Array): string {
  const checksum = new Crc32Checksum()
  checksum.update(bytes)
  return checksum.digestBase64()
}

export async function crc64NvmeBase64(bytes: Uint8Array): Promise<string> {
  const checksum = new Crc64NvmeChecksum()
  checksum.update(bytes)
  return checksum.digestBase64()
}

const CRC32_TABLE = createCrc32Table()

function createCrc32Table(): Uint32Array {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
}

function updateCrc32(crc: number, bytes: Uint8Array): number {
  let value = crc
  for (const byte of bytes) {
    value = CRC32_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8)
  }
  return value >>> 0
}
