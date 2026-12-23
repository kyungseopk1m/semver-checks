import sharp from 'sharp';
export const crop = (image: sharp.Sharp) => image.trim(10);
