/**
 * Scan photos: the label photo a player took, kept so the player and CinCin staff can check a
 * scan against the bottle it found. They are kept in a private Sevalla object storage bucket
 * (Cloudflare R2 underneath, through its S3 API) and only ever shown through a signed link that
 * works for a few minutes.
 *
 * A photo is stored at scans/<userId>/<scanId>.<ext>, so a player's photos can all be found, and
 * deleted, by their user ID. The daily delete-old-scan-photos job deletes each photo
 * config.storage.photoKeepDays (90) days after it was taken (documentation/backendREADME.md,
 * "Scan photos").
 *
 * Off until config.storage is filled in: nothing is kept, and there are no photo links.
 */
const { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const config = require("../config");
const prisma = require("../config/database");

const EXTENSIONS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

let client = null;
function s3() {
  const { endpoint, region, accessKeyId, secretAccessKey } = config.storage;
  if (!client) {
    client = new S3Client({
      endpoint,
      region,
      credentials: { accessKeyId, secretAccessKey },
      // <endpoint>/<bucket>/<key>: R2's endpoint host, whose certificate a bucket subdomain might not share
      forcePathStyle: true,
      // Checksums only where S3 requires them: S3-compatible stores don't all take the SDK's newer
      // defaults, and a photo link then carries no checksum parameter
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return client;
}

/** Whether scan photos are kept: storage is configured */
function isEnabled() {
  const { endpoint, accessKeyId, secretAccessKey, scansBucket } = config.storage;
  return Boolean(endpoint && accessKeyId && secretAccessKey && scansBucket);
}

/**
 * Keep the photo of a scan. Returns the key it's stored at, or null when photos aren't kept.
 * Throws if the upload fails.
 */
async function saveScanPhoto({ userId, scanId, imageBase64, mimeType = "image/jpeg" }) {
  if (!isEnabled()) return null;
  const ext = EXTENSIONS[mimeType];
  if (!ext) throw new Error(`Can't keep a ${mimeType} photo`);
  const key = `scans/${userId}/${scanId}.${ext}`;
  await s3().send(new PutObjectCommand({
    Bucket: config.storage.scansBucket,
    Key: key,
    Body: Buffer.from(imageBase64, "base64"),
    ContentType: mimeType,
    CacheControl: "private, max-age=900",
  }));
  return key;
}

/** Whether the photo at `key`, taken at `takenAt`, is still kept */
function isKept(key, takenAt) {
  if (!key || !isEnabled()) return false;
  return Date.now() - new Date(takenAt).getTime() <= config.storage.photoKeepDays * 24 * 60 * 60 * 1000;
}

/**
 * A link to the photo at `key` that works for config.storage.photoLinkSecs. Null without a photo,
 * and for one taken (`takenAt`) longer ago than the bucket keeps photos.
 */
async function scanPhotoUrl(key, takenAt = new Date()) {
  if (!isKept(key, takenAt)) return null;
  return getSignedUrl(s3(), new GetObjectCommand({ Bucket: config.storage.scansBucket, Key: key }), {
    expiresIn: config.storage.photoLinkSecs,
  });
}

/** Delete every photo a player took. Returns how many there were. */
async function deleteScanPhotos(userId) {
  if (!isEnabled()) return 0;
  const Bucket = config.storage.scansBucket;
  let deleted = 0;
  let ContinuationToken;
  do {
    const page = await s3().send(new ListObjectsV2Command({ Bucket, Prefix: `scans/${userId}/`, ContinuationToken }));
    const keys = (page.Contents || []).map(({ Key }) => ({ Key }));
    if (keys.length) {
      await s3().send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys, Quiet: true } }));
      deleted += keys.length;
    }
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return deleted;
}

// Most keys one DeleteObjects request takes
const DELETE_BATCH = 1000;

/**
 * Delete the photos of scans taken longer ago than config.storage.photoKeepDays, and forget their
 * keys. Run daily (the delete-old-scan-photos job). Returns how many were deleted. A batch that
 * can't be deleted keeps its keys, so the next run tries it again.
 */
async function deleteOldScanPhotos() {
  if (!isEnabled()) return 0;
  const takenBefore = new Date(Date.now() - config.storage.photoKeepDays * 24 * 60 * 60 * 1000);
  let deleted = 0;
  for (;;) {
    const scans = await prisma.bottleScan.findMany({
      where: { rawImageUrl: { not: null }, createdAt: { lt: takenBefore } },
      select: { id: true, rawImageUrl: true },
      orderBy: { createdAt: "asc" },
      take: DELETE_BATCH,
    });
    if (!scans.length) return deleted;
    const result = await s3().send(new DeleteObjectsCommand({
      Bucket: config.storage.scansBucket,
      Delete: { Objects: scans.map((scan) => ({ Key: scan.rawImageUrl })), Quiet: true },
    }));
    // With Quiet, only the keys that couldn't be deleted come back
    const failed = new Set((result.Errors || []).map((e) => e.Key));
    const gone = scans.filter((scan) => !failed.has(scan.rawImageUrl));
    await prisma.bottleScan.updateMany({ where: { id: { in: gone.map((scan) => scan.id) } }, data: { rawImageUrl: null } });
    deleted += gone.length;
    if (failed.size) throw new Error(`${failed.size} old scan photo(s) not deleted: ${result.Errors[0].Code || "error"}`);
  }
}

module.exports = { isEnabled, isKept, saveScanPhoto, scanPhotoUrl, deleteScanPhotos, deleteOldScanPhotos };
