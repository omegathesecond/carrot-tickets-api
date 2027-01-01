import { join } from 'path';

// PDFKit caches images by filename, including across pages of a ticket bundle.
export const carrotIcon = join(__dirname, '../../assets/carrot-icon.png');
