import fs from 'node:fs';
import { json } from './http.js';
import { findThemeGalleryPicture, readThemeGallery } from '../theme-gallery-catalog.js';

/**
 * Optional theme gallery records and their pictures, read from the local theme gallery folder.
 * @param {{ dir?: string, demo?: boolean }} [options]
 * @returns {Record<string, (req: any, res: any) => void>}
 */
export function createThemeGalleryRoutes(options = {}) {
  return {
    'GET /api/theme-gallery': (_req, res) => {
      try {
        json(res, readThemeGallery(options));
      } catch (error) {
        json(res, { error: error.message }, 500);
      }
    },

    'GET /api/theme-gallery/picture': (req, res) => {
      let url = new URL(req.url, 'http://localhost');
      let entry = url.searchParams.get('entry') ?? '';
      let index = Number(url.searchParams.get('index') ?? '0');
      let picture = Number.isInteger(index) && index >= 0 && index <= 12
        ? findThemeGalleryPicture(options, entry, index)
        : null;
      if (!picture) {
        json(res, { error: 'Picture not found in the theme gallery folder.' }, 404);
        return;
      }
      fs.readFile(picture.file, (error, bytes) => {
        if (error) {
          json(res, { error: 'Picture could not be read.' }, 404);
          return;
        }
        res.writeHead(200, {
          'Content-Type': picture.type,
          'Content-Length': bytes.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(bytes);
      });
    },
  };
}
