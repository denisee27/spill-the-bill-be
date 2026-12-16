import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
import { AppError, BadRequestError, ForbiddenError, NotFoundError } from '../errors/http-errors.js';
import { saveFile, deleteFile } from '../../infra/storage/index.js';

export const MEDIA_LIMITS = {
  maxImagesPerListing: 8,
  maxVideosPerListing: 1,
  maxImageBytes: 10 * 1024 * 1024,
  maxVideoBytes: 50 * 1024 * 1024,
  maxVideoSeconds: 60,
  maxPendingUploads: 40, // unattached uploads per user
  imageLongSide: 1600,
  imageQuality: 80,
  thumbLongSide: 600,
};

export const IMAGE_MIME = ['image/jpeg', 'image/png', 'image/webp'];
export const VIDEO_MIME = ['video/mp4', 'video/quicktime', 'video/webm'];
export const MEDIA_TMP_DIR = path.join(os.tmpdir(), 'stb-media');

const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Listing photos and videos. Upload first (POST /media/*), attach by id when the
 * listing is saved. Images are converted synchronously; videos are queued and
 * transcoded one at a time so the API stays responsive.
 */
export const makeMediaService = ({ prisma, ffmpeg, logger }) => {
  const toPublic = (m) => ({
    id: m.id,
    type: m.type,
    status: m.status,
    url: m.url,
    posterUrl: m.posterUrl,
    width: m.width,
    height: m.height,
    durationSec: m.durationSec,
    sortOrder: m.sortOrder,
    error: m.status === 'FAILED' ? m.error : undefined,
  });

  const assertQuota = async (ownerId) => {
    const pending = await prisma.productMedia.count({ where: { ownerId, productId: null } });
    if (pending >= MEDIA_LIMITS.maxPendingUploads) {
      throw new BadRequestError('Too many unsaved uploads. Save or discard your current listing first.');
    }
  };

  const uploadImages = async (ownerId, files) => {
    if (!files?.length) throw new BadRequestError('Choose at least one photo.');
    if (files.length > MEDIA_LIMITS.maxImagesPerListing) throw new BadRequestError(`Up to ${MEDIA_LIMITS.maxImagesPerListing} photos at a time.`);
    await assertQuota(ownerId);

    const out = [];
    for (const file of files) {
      if (!IMAGE_MIME.includes(file.mimetype)) throw new BadRequestError('Photos must be JPG, PNG or WebP.');
      if (file.size > MEDIA_LIMITS.maxImageBytes) throw new BadRequestError('Each photo must be 10 MB or smaller.');
      let image;
      let thumb;
      try {
        const base = sharp(file.buffer, { failOn: 'error' }).rotate(); // honour EXIF orientation, then drop EXIF
        image = await base
          .clone()
          .resize({ width: MEDIA_LIMITS.imageLongSide, height: MEDIA_LIMITS.imageLongSide, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: MEDIA_LIMITS.imageQuality, effort: 4 })
          .toBuffer({ resolveWithObject: true });
        thumb = await base
          .clone()
          .resize({ width: MEDIA_LIMITS.thumbLongSide, height: MEDIA_LIMITS.thumbLongSide, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 75 })
          .toBuffer();
      } catch {
        throw new BadRequestError('One of the photos could not be read. Try another file.');
      }
      const id = uuidv4();
      const url = await saveFile(image.data, `media/${id}.webp`, 'image/webp');
      const posterUrl = await saveFile(thumb, `media/${id}-thumb.webp`, 'image/webp');
      const media = await prisma.productMedia.create({
        data: {
          id, ownerId, type: 'IMAGE', status: 'READY', url, posterUrl,
          width: image.info.width, height: image.info.height, sizeBytes: image.data.length,
        },
      });
      out.push(toPublic(media));
    }
    return out;
  };

  // ── Video queue ──────────────────────────────────────────────────────────
  let running = false;
  const queue = [];

  const processVideo = async (mediaId) => {
    const media = await prisma.productMedia.findUnique({ where: { id: mediaId } });
    if (!media || media.status !== 'PROCESSING' || !media.sourcePath) return;
    const outFile = path.join(MEDIA_TMP_DIR, `${mediaId}.mp4`);
    const posterFile = path.join(MEDIA_TMP_DIR, `${mediaId}.jpg`);
    try {
      await ffmpeg.transcode(media.sourcePath, outFile, { maxSeconds: MEDIA_LIMITS.maxVideoSeconds });
      await ffmpeg.poster(outFile, posterFile).catch(() => null);
      const info = await ffmpeg.probe(outFile);
      const video = await fs.readFile(outFile);
      const url = await saveFile(video, `media/${mediaId}.mp4`, 'video/mp4');
      let posterUrl = null;
      try {
        const posterWebp = await sharp(await fs.readFile(posterFile)).webp({ quality: 75 }).toBuffer();
        posterUrl = await saveFile(posterWebp, `media/${mediaId}-poster.webp`, 'image/webp');
      } catch {
        // no poster — the player shows the first frame instead
      }
      await prisma.productMedia.update({
        where: { id: mediaId },
        data: { status: 'READY', url, posterUrl, sourcePath: null, width: info.width, height: info.height, durationSec: info.durationSec, sizeBytes: video.length },
      });
      logger.info({ mediaId, bytes: video.length }, 'Video transcoded');
    } catch (err) {
      logger.error({ mediaId, err: { message: err.message } }, 'Video transcode failed');
      await prisma.productMedia.update({
        where: { id: mediaId },
        data: { status: 'FAILED', sourcePath: null, error: 'We could not process this video. Try a different file (MP4, under 60 seconds).' },
      }).catch(() => {});
    } finally {
      await Promise.all([media.sourcePath, outFile, posterFile].map((f) => fs.unlink(f).catch(() => {})));
    }
  };

  const drain = async () => {
    if (running) return;
    running = true;
    try {
      while (queue.length) await processVideo(queue.shift());
    } finally {
      running = false;
    }
  };

  const enqueue = (mediaId) => {
    if (!queue.includes(mediaId)) queue.push(mediaId);
    setImmediate(drain);
  };

  /** Pick up videos left over from a restart. Called by the job runner. */
  const resumePending = async () => {
    const stuck = await prisma.productMedia.findMany({ where: { type: 'VIDEO', status: 'PROCESSING' }, select: { id: true, sourcePath: true } });
    for (const m of stuck) {
      const exists = m.sourcePath && (await fs.access(m.sourcePath).then(() => true, () => false));
      if (exists) enqueue(m.id);
      else await prisma.productMedia.update({ where: { id: m.id }, data: { status: 'FAILED', error: 'Upload was interrupted. Please upload the video again.' } });
    }
  };

  const uploadVideo = async (ownerId, file) => {
    if (!file) throw new BadRequestError('Choose a video.');
    const cleanup = () => fs.unlink(file.path).catch(() => {});
    try {
      if (!VIDEO_MIME.includes(file.mimetype)) throw new BadRequestError('Videos must be MP4, MOV or WebM.');
      if (file.size > MEDIA_LIMITS.maxVideoBytes) throw new BadRequestError('Videos must be 50 MB or smaller.');
      if (!(await ffmpeg.isAvailable())) throw new AppError('Video uploads are not available right now.', 503);
      await assertQuota(ownerId);
      let info;
      try {
        info = await ffmpeg.probe(file.path);
      } catch {
        throw new BadRequestError('This video could not be read. Try another file.');
      }
      if (!info.hasVideo) throw new BadRequestError('This file has no video track.');
      if (info.durationSec > MEDIA_LIMITS.maxVideoSeconds + 0.5) throw new BadRequestError('Videos can be up to 60 seconds long.');
      const media = await prisma.productMedia.create({
        data: { ownerId, type: 'VIDEO', status: 'PROCESSING', sourcePath: file.path, durationSec: info.durationSec, sizeBytes: file.size },
      });
      enqueue(media.id);
      return toPublic(media);
    } catch (err) {
      await cleanup();
      throw err;
    }
  };

  const get = async (ownerId, id) => {
    const media = await prisma.productMedia.findUnique({ where: { id } });
    if (!media) throw new NotFoundError('Upload not found');
    if (media.ownerId !== ownerId) throw new ForbiddenError('Access denied');
    return toPublic(media);
  };

  const removeFiles = (m) => Promise.all([deleteFile(m.url), deleteFile(m.posterUrl), m.sourcePath ? fs.unlink(m.sourcePath).catch(() => {}) : null]);

  const remove = async (ownerId, id) => {
    const media = await prisma.productMedia.findUnique({ where: { id } });
    if (!media) throw new NotFoundError('Upload not found');
    if (media.ownerId !== ownerId) throw new ForbiddenError('Access denied');
    if (media.productId) throw new BadRequestError('Remove it from the listing instead.');
    await prisma.productMedia.delete({ where: { id } });
    await removeFiles(media);
    return { deleted: true };
  };

  /**
   * Validate and attach media to a listing inside the caller's transaction.
   * `mediaIds` is the full ordered list the listing should end up with; media
   * that was on the listing but is no longer listed is detached (and later
   * cleaned up as an orphan).
   */
  const attachToProduct = async (tx, { ownerId, productId, mediaIds }) => {
    const ids = [...new Set(mediaIds ?? [])];
    const rows = ids.length ? await tx.productMedia.findMany({ where: { id: { in: ids } } }) : [];
    if (rows.length !== ids.length) throw new BadRequestError('Some uploads were not found. Please upload them again.');
    for (const m of rows) {
      if (m.ownerId !== ownerId) throw new ForbiddenError('You can only use your own uploads.');
      if (m.productId && m.productId !== productId) throw new BadRequestError('An upload already belongs to another listing.');
      if (m.status === 'FAILED') throw new BadRequestError('Remove the video that failed to process.');
    }
    const images = rows.filter((m) => m.type === 'IMAGE');
    const videos = rows.filter((m) => m.type === 'VIDEO');
    if (images.length < 1) throw new BadRequestError('Add at least one photo.');
    if (images.length > MEDIA_LIMITS.maxImagesPerListing) throw new BadRequestError(`Up to ${MEDIA_LIMITS.maxImagesPerListing} photos per listing.`);
    if (videos.length > MEDIA_LIMITS.maxVideosPerListing) throw new BadRequestError('One video per listing.');

    await tx.productMedia.updateMany({ where: { productId, id: { notIn: ids } }, data: { productId: null } });
    await Promise.all(ids.map((id, i) => tx.productMedia.update({ where: { id }, data: { productId, sortOrder: i } })));
  };

  /** Delete uploads that were never attached (or were detached) more than a day ago. */
  const cleanupOrphans = async () => {
    const orphans = await prisma.productMedia.findMany({
      where: { productId: null, createdAt: { lt: new Date(Date.now() - ORPHAN_AGE_MS) }, status: { not: 'PROCESSING' } },
      take: 200,
    });
    for (const m of orphans) {
      await prisma.productMedia.delete({ where: { id: m.id } }).catch(() => {});
      await removeFiles(m);
    }
    return orphans.length;
  };

  return { uploadImages, uploadVideo, get, remove, attachToProduct, cleanupOrphans, resumePending, toPublic, isVideoAvailable: () => ffmpeg.isAvailable() };
};
