import sharp from 'sharp';
export async function thumbnail(data: Buffer): Promise<Buffer> {
  return sharp(data).resize(160, 90, { fit: 'cover' }).png().toBuffer();
}
