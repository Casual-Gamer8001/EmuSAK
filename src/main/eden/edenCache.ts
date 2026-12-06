import crypto from "crypto";
import zlib from "zlib";

// Eden's shader cache, vulkan.bin: the 8-byte magic "yuzucach", a u32 cache version, then one record per pipeline, back
// to back with no index. A record is a u32 shader count, that many serialized shader environments, then the pipeline's
// key. The checks here are the Eden shader server's (scripts/eden-cache.mjs), which follow Eden's shader_environment.cpp
// (Serialize, LoadPipelines), vk_pipeline_cache.cpp and fixed_pipeline_state.h for cache version 17 (Eden 0.2) and 18 and
// 19 (nightlies that also put the Vulkan driver into every graphics key), so EmuSAK reads a cache exactly the way the
// server does. Eden deletes the whole file when its version differs or any record fails to read, and a graphics record
// with more than 5 shaders or without a VertexB shader ends Eden while it boots, so EmuSAK only ever writes files that
// read cleanly from start to end.

export const EDEN_CACHE_FILE_NAME = "vulkan.bin";
// Eden's driver binary cache. It holds machine code for one exact GPU driver, so EmuSAK never shares, downloads or
// changes it.
export const EDEN_DRIVER_CACHE_FILE_NAME = "vulkan_pipelines.bin";
export const EDEN_CACHE_HEADER_SIZE = 12;
export const SUPPORTED_EDEN_CACHE_VERSIONS: ReadonlyArray<number> = [17, 18, 19];
// The largest cache EmuSAK reads, downloads or writes: the Eden shader server's limit.
export const MAX_EDEN_CACHE_BYTES = 256 * 1024 * 1024;
// At most one shader per KiB of the size limit, as on the server. Graphics records take at least 1,216 bytes, so this
// only stops caches made of masses of tiny compute records.
export const maxEdenShaderCount = (maxCacheBytes: number) => Math.max(1, Math.floor(maxCacheBytes / 1024));

const EDEN_CACHE_MAGIC = Buffer.from("yuzucach", "ascii");
const ENV_HEADER_SIZE = 68;
const COMPUTE_KEY_SIZE = 24;
// A graphics key is six u64 shader hashes followed by the FixedPipelineState.
const STATE_OFFSET = 48;
const DRIVER_ID_OFFSET = 16;
const DRIVER_VERSION_OFFSET = 20;
const STAGE_GEOMETRY = 3;
const STAGE_COMPUTE = 5;
const XFB_BIT = 1 << 6;
// Eden looks for a shader's end within its first 0x100000 bytes and stores 16 bytes more than it found, so no shader in
// a cache Eden wrote is longer than this.
const MAX_SHADER_CODE_BYTES = 0x100000 + 16;
const MAX_TABLE_ENTRIES = 1000000;
// The stage each hash slot belongs to: VertexA, VertexB, TessellationControl, TessellationEval, Geometry, Fragment.
const SLOT_STAGES = [6, 0, 1, 2, 3, 4];
const VERTEX_B_SLOT = 1;
// Eden's loader keeps a graphics pipeline's shaders in a static_vector of 5, so a sixth one ends Eden.
const MAX_GRAPHICS_SHADERS = 5;
const ZERO_DRIVER_VERSION = Buffer.alloc(4);
const MIDDLE_DOT = "\u00b7";

// The dynamic-state features in the state's first word. Eden skips graphics records whose features differ from the GPU's.
const FEATURE_BITS: ReadonlyArray<{ bit: number, name: string }> = [
  { bit: 1 << 0, name: "EDS1" },
  { bit: 1 << 1, name: "EDS2" },
  { bit: 1 << 2, name: "logic op" },
  { bit: 1 << 3, name: "EDS3 blend" },
  { bit: 1 << 4, name: "EDS3 enables" },
  { bit: 1 << 5, name: "vertex input" },
  { bit: 1 << 20, name: "color write" },
];

// Vulkan's VkDriverId values.
const DRIVER_NAMES: { [driverId: number]: string } = {
  1: "AMD",
  2: "AMD (AMDVLK)",
  3: "AMD (RADV)",
  4: "NVIDIA",
  5: "Intel",
  6: "Intel (Mesa)",
  7: "Imagination",
  8: "Qualcomm",
  9: "ARM",
  10: "SwiftShader",
  11: "Stadia",
  12: "Broadcom",
  13: "Software (llvmpipe)",
  14: "Mac (MoltenVK)",
  15: "CoreAVI",
  16: "Juice",
  17: "VeriSilicon",
  18: "Qualcomm (Turnip)",
  19: "Broadcom (V3DV)",
  20: "ARM (PanVK)",
  21: "Samsung",
  22: "Venus",
  23: "Dozen",
  24: "NVIDIA (NVK)",
  25: "Imagination (Mesa)",
  26: "Apple (Honeykrisp)",
};

export type EdenCacheErrorCode = "INVALID_EDEN_CACHE" | "EDEN_CACHE_VERSION_UNSUPPORTED" | "EDEN_CACHE_DAMAGED" | "EDEN_CACHE_TOO_LARGE";

export type EdenRecord = {
  start: number,
  end: number,
  keyStart: number,
  isCompute: boolean
};

export type EdenCache = {
  data: Buffer,
  version: number | null,
  records: EdenRecord[],
  graphicsCount: number,
  computeCount: number,
  error: string | null,
  errorCode: EdenCacheErrorCode | null,
  errorOffset: number
};

// The GPU a graphics record was built for: its feature bits and, from version 18, the Vulkan driver id and version.
export type EdenStamp = {
  features: number,
  driverId: number | null,
  driverVersion: number | null
};

// The GPUs that can use the same graphics records: one cache version, driver id and feature set. The driver version is
// left out, because EmuSAK writes the player's own into each record it installs.
export type EdenPool = {
  cacheVersion: number,
  driverId: number | null,
  features: number
};

// A pool plus the exact driver version, as the newest graphics record of a cache on this computer has it.
export type EdenFullStamp = EdenPool & {
  driverVersion: number | null
};

export class EdenCacheError extends Error {
  code: string;
  details: { [key: string]: unknown };

  constructor(code: string, message: string, details: { [key: string]: unknown } = {}) {
    super(message);
    Object.setPrototypeOf(this, EdenCacheError.prototype);
    this.name = "EdenCacheError";
    this.code = code;
    this.details = details;
  }
}

export const isEdenCacheError = (error: unknown): error is EdenCacheError =>
  error instanceof EdenCacheError || (typeof error === "object" && error !== null && (error as Error).name === "EdenCacheError");

export const isSupportedEdenCacheVersion = (version: number | null) => version !== null && SUPPORTED_EDEN_CACHE_VERSIONS.indexOf(version) >= 0;
// The cache version in the header of a vulkan.bin (its first EDEN_CACHE_HEADER_SIZE bytes are enough), or null when the
// data isn't an Eden cache.
export const readEdenCacheVersion = (data: Buffer) => (data.length >= EDEN_CACHE_HEADER_SIZE && data.subarray(0, EDEN_CACHE_MAGIC.length).equals(EDEN_CACHE_MAGIC)
  ? data.readUInt32LE(8)
  : null);
export const edenHasDriverStamp = (version: number) => version >= 18;
export const edenGraphicsKeySize = (version: number) => STATE_OFFSET + (edenHasDriverStamp(version) ? 1008 : 1000);
export const edenFeatureMask = (version: number) => (edenHasDriverStamp(version) ? (0x3f | (1 << 20)) >>> 0 : 0x3f);

// FixedPipelineState::Size(): how much of the state Eden compares when it looks a pipeline up. The bytes after it are
// leftovers that differ from run to run.
export const edenComparedStateSize = (version: number, raw1: number) => {
  const stamped = edenHasDriverStamp(version);
  const shift = stamped ? 0 : 8;
  if (raw1 & XFB_BIT) return stamped ? 1008 : 1000;
  const vertexInput = (raw1 & (1 << 5)) !== 0;
  const blend3 = (raw1 & (1 << 3)) !== 0;
  if (vertexInput && blend3) return 80 - shift;
  if (vertexInput) return 112 - shift;
  if (raw1 & 1) return 368 - shift;
  return 432 - shift;
};

// A u64 as a Number. Values of 2^32 and up are far past every bound checked here, so precision beyond 2^53 never matters.
const readU64 = (data: Buffer, offset: number) => data.readUInt32LE(offset + 4) * 0x100000000 + data.readUInt32LE(offset);

const TRUNCATED = "the file ends in the middle of a shader";

type Parsed<T> = { error: string } | T;

// GenericEnvironment::Serialize: a u64 code size and four u64 table sizes, seven u32 fields (local memory, texture bound,
// start address, lowest and highest address, viewport transform, stage), the code, the four tables, then the compute
// info or the shader program header. Returns where the environment ends, or why it can't be read.
const skipEnvironment = (data: Buffer, offset: number): Parsed<{ end: number, stage: number }> => {
  if (offset + ENV_HEADER_SIZE > data.length) return { error: TRUNCATED };
  const codeSize = readU64(data, offset);
  const textures = readU64(data, offset + 8);
  const formats = readU64(data, offset + 16);
  const cbufs = readU64(data, offset + 24);
  const replacements = readU64(data, offset + 32);
  const lowest = data.readUInt32LE(offset + 52);
  const highest = data.readUInt32LE(offset + 56);
  const stage = data.readUInt32LE(offset + 64);

  if (stage > 6) return { error: `unexpected shader stage ${stage}` };
  if (codeSize < 8 || codeSize > MAX_SHADER_CODE_BYTES || codeSize % 8 !== 0) {
    return { error: `unexpected shader size ${codeSize}` };
  }
  if (highest < lowest || highest - lowest + 8 !== codeSize) return { error: "shader size does not match its addresses" };
  if (textures > MAX_TABLE_ENTRIES || formats > MAX_TABLE_ENTRIES || cbufs > MAX_TABLE_ENTRIES || replacements > MAX_TABLE_ENTRIES) {
    return { error: "unexpected table size" };
  }

  let end = offset + ENV_HEADER_SIZE + codeSize + textures * 8 + formats * 8 + cbufs * 12 + replacements * 12;
  end += stage === STAGE_COMPUTE ? 16 : 0x50 + (stage === STAGE_GEOMETRY ? 32 : 0);
  if (end > data.length) return { error: TRUNCATED };
  return { end, stage };
};

const parseRecord = (data: Buffer, offset: number, graphicsKeySize: number): Parsed<{ record: EdenRecord }> => {
  if (offset + 4 > data.length) return { error: TRUNCATED };
  const shaderCount = data.readUInt32LE(offset);
  if (shaderCount < 1 || shaderCount > 6) return { error: `unexpected shader count ${shaderCount}` };

  let cursor = offset + 4;
  const stages: number[] = [];
  for (let index = 0; index < shaderCount; index += 1) {
    const environment = skipEnvironment(data, cursor);
    if ("error" in environment) return environment;
    stages.push(environment.stage);
    cursor = environment.end;
  }

  const isCompute = stages[0] === STAGE_COMPUTE;
  if (isCompute && shaderCount !== 1) return { error: `compute record with ${shaderCount} shaders` };
  if (stages.some(stage => (stage === STAGE_COMPUTE) !== isCompute)) return { error: "mixed compute and graphics shaders" };
  if (!isCompute && shaderCount > MAX_GRAPHICS_SHADERS) {
    return { error: `graphics record with ${shaderCount} shaders, more than the ${MAX_GRAPHICS_SHADERS} Eden can load` };
  }

  const keySize = isCompute ? COMPUTE_KEY_SIZE : graphicsKeySize;
  if (cursor + keySize > data.length) return { error: TRUNCATED };
  if (isCompute) {
    if (readU64(data, cursor) === 0) return { error: "compute record without a shader hash" };
  } else {
    // Each non-zero hash slot must hold the next shader, in slot order, and every shader must have its slot.
    let matched = 0;
    for (let slot = 0; slot < SLOT_STAGES.length; slot += 1) {
      if (readU64(data, cursor + slot * 8) === 0) continue;
      if (matched >= shaderCount || stages[matched] !== SLOT_STAGES[slot]) return { error: "shader hashes do not match the shaders" };
      matched += 1;
    }
    if (matched !== shaderCount) return { error: "shader hashes do not match the shaders" };
    // Eden builds a pipeline's stages from VertexB on. Without VertexB its build loop writes outside its stage arrays.
    if (readU64(data, cursor + VERTEX_B_SLOT * 8) === 0) return { error: "graphics record without a VertexB shader, which Eden can't load" };
  }

  return { record: { start: offset, end: cursor + keySize, keyStart: cursor, isCompute } };
};

// Reads a whole vulkan.bin the way Eden's LoadPipelines walks it, with explicit bounds checks where Eden relies on stream
// errors. Never throws: the walk stops at the first problem, which is reported with the records read before it, or once
// it has read maxRecords records and the file goes on.
export const parseEdenCache = (data: Buffer, maxRecords = Infinity): EdenCache => {
  const cache: EdenCache = { data, version: null, records: [], graphicsCount: 0, computeCount: 0, error: null, errorCode: null, errorOffset: -1 };
  const fail = (errorCode: EdenCacheErrorCode, error: string, errorOffset: number) => {
    cache.errorCode = errorCode;
    cache.error = error;
    cache.errorOffset = errorOffset;
    return cache;
  };

  if (data.length < EDEN_CACHE_HEADER_SIZE) return fail("INVALID_EDEN_CACHE", "the file is empty or too small", 0);
  if (!data.subarray(0, EDEN_CACHE_MAGIC.length).equals(EDEN_CACHE_MAGIC)) return fail("INVALID_EDEN_CACHE", "this is not an Eden shader cache", 0);

  cache.version = data.readUInt32LE(8);
  if (!isSupportedEdenCacheVersion(cache.version)) {
    return fail("EDEN_CACHE_VERSION_UNSUPPORTED", `cache version ${cache.version} is not supported`, 8);
  }

  const graphicsKeySize = edenGraphicsKeySize(cache.version);
  let offset = EDEN_CACHE_HEADER_SIZE;
  while (offset < data.length) {
    if (cache.records.length >= maxRecords) return fail("EDEN_CACHE_TOO_LARGE", `the cache holds more than ${maxRecords} shaders`, offset);
    const parsed = parseRecord(data, offset, graphicsKeySize);
    if ("error" in parsed) return fail("EDEN_CACHE_DAMAGED", parsed.error, offset);
    cache.records.push(parsed.record);
    if (parsed.record.isCompute) cache.computeCount += 1;
    else cache.graphicsCount += 1;
    offset = parsed.record.end;
  }
  return cache;
};

// parseEdenCache for files EmuSAK downloads or writes: anything short of a clean read from the first byte to the last is
// an error.
export const readEdenCache = (data: Buffer, maxRecords = Infinity): EdenCache => {
  const cache = parseEdenCache(data, maxRecords);
  if (!cache.errorCode) return cache;

  if (cache.errorCode === "EDEN_CACHE_TOO_LARGE") {
    throw new EdenCacheError("EDEN_CACHE_TOO_LARGE", `The cache holds more than ${maxRecords} shaders.`, { maxShaderCount: maxRecords });
  }
  if (cache.errorCode === "EDEN_CACHE_DAMAGED") {
    throw new EdenCacheError(
      "EDEN_CACHE_DAMAGED",
      `The cache is damaged or cut off at byte ${cache.errorOffset}, after ${cache.records.length} shaders (${cache.error}).`,
      { reason: cache.error, errorOffset: cache.errorOffset, validRecords: cache.records.length, cacheVersion: cache.version }
    );
  }
  if (cache.errorCode === "EDEN_CACHE_VERSION_UNSUPPORTED") {
    throw new EdenCacheError(
      "EDEN_CACHE_VERSION_UNSUPPORTED",
      `Eden cache version ${cache.version} is not supported. EmuSAK reads versions ${SUPPORTED_EDEN_CACHE_VERSIONS.join(", ")}.`,
      { cacheVersion: cache.version, supportedVersions: SUPPORTED_EDEN_CACHE_VERSIONS.slice() }
    );
  }
  throw new EdenCacheError(cache.errorCode, `${cache.error[0].toUpperCase()}${cache.error.slice(1)}.`);
};

// Where the readable part of a cache ends: after its last good record, or right after the header when no record reads.
// 0 when the header itself is unusable (not an Eden cache, or a version EmuSAK doesn't read).
export const edenReadableLength = (cache: EdenCache) => {
  if (!isSupportedEdenCacheVersion(cache.version)) return 0;
  const last = cache.records[cache.records.length - 1];
  return last ? last.end : EDEN_CACHE_HEADER_SIZE;
};

export const edenCacheHeader = (version: number) => {
  const header = Buffer.alloc(EDEN_CACHE_HEADER_SIZE);
  EDEN_CACHE_MAGIC.copy(header);
  header.writeUInt32LE(version, 8);
  return header;
};

export const edenRecordStamp = (cache: EdenCache, record: EdenRecord): EdenStamp | null => {
  if (record.isCompute) return null;
  const state = record.keyStart + STATE_OFFSET;
  const stamped = edenHasDriverStamp(cache.version);
  return {
    features: (cache.data.readUInt32LE(state) & edenFeatureMask(cache.version)) >>> 0,
    driverId: stamped ? cache.data.readUInt32LE(state + DRIVER_ID_OFFSET) : null,
    driverVersion: stamped ? cache.data.readUInt32LE(state + DRIVER_VERSION_OFFSET) : null,
  };
};

export const edenRecordPool = (cache: EdenCache, record: EdenRecord): EdenPool | null => {
  const stamp = edenRecordStamp(cache, record);
  return stamp && { cacheVersion: cache.version, driverId: stamp.driverId, features: stamp.features };
};

const newestGraphicsRecord = (cache: EdenCache) => {
  for (let index = cache.records.length - 1; index >= 0; index -= 1) {
    if (!cache.records[index].isCompute) return cache.records[index];
  }
  return null;
};

// A cache belongs to the pool of its newest graphics record, the GPU that wrote the end of the file.
export const edenCachePool = (cache: EdenCache): EdenPool | null => {
  const record = newestGraphicsRecord(cache);
  return record && edenRecordPool(cache, record);
};

// The full stamp of a cache's newest graphics record: the GPU, driver and Eden version that wrote the end of the file.
export const edenCacheStamp = (cache: EdenCache): EdenFullStamp | null => {
  const record = newestGraphicsRecord(cache);
  if (!record) return null;
  const stamp = edenRecordStamp(cache, record);
  return { cacheVersion: cache.version, features: stamp.features, driverId: stamp.driverId, driverVersion: stamp.driverVersion };
};

export const isSameEdenPool = (left: EdenPool | null, right: EdenPool | null) => Boolean(left && right)
  && left.cacheVersion === right.cacheVersion
  && left.driverId === right.driverId
  && left.features === right.features;

// Pool keys name a pool's folder on the server, for example eden-v19-driver4-features100007 (features in hex). Version 17
// keys have no driver id, because those caches don't record one.
export const edenPoolKey = ({ cacheVersion, driverId, features }: EdenPool) =>
  `eden-v${cacheVersion}${edenHasDriverStamp(cacheVersion) ? `-driver${driverId}` : ""}-features${(features >>> 0).toString(16)}`;

const POOL_KEY_PATTERN = /^eden-v(\d{1,3})(?:-driver(\d{1,10}))?-features([0-9a-f]{1,8})$/;

// Only the exact key edenPoolKey writes is accepted, so each pool has one name and a key can never reach outside it.
export const parseEdenPoolKey = (key: unknown): EdenPool | null => {
  if (typeof key !== "string") return null;
  const match = POOL_KEY_PATTERN.exec(key);
  if (!match) return null;

  const cacheVersion = Number(match[1]);
  if (!isSupportedEdenCacheVersion(cacheVersion)) return null;
  const stamped = edenHasDriverStamp(cacheVersion);
  if (stamped !== (match[2] !== undefined)) return null;
  const driverId = stamped ? Number(match[2]) : null;
  if (stamped && driverId > 0xffffffff) return null;
  const features = parseInt(match[3], 16);
  if ((features & ~edenFeatureMask(cacheVersion)) !== 0) return null;

  const pool = { cacheVersion, driverId, features };
  return edenPoolKey(pool) === key ? pool : null;
};

export const edenFeatureNames = (features: number) => FEATURE_BITS.filter(({ bit }) => (features & bit) !== 0).map(({ name }) => name);

export const edenFeaturesHex = (features: number) => `0x${(features >>> 0).toString(16)}`;

export const edenDriverName = (driverId: number | null) => {
  if (driverId === null || driverId === undefined) return null;
  return DRIVER_NAMES[driverId] || `Driver ${driverId}`;
};

// A short name for people, such as "NVIDIA · cache v19". Version 17 caches don't name their driver, so their features do.
export const edenPoolLabel = (pool: EdenPool) => {
  const gpu = pool.driverId === null || pool.driverId === undefined
    ? `Features ${edenFeaturesHex(pool.features)}`
    : edenDriverName(pool.driverId);
  return `${gpu} ${MIDDLE_DOT} cache v${pool.cacheVersion}`;
};

// Identifies a record by the key bytes Eden compares when it looks a pipeline up, reading the driver version as 0, the
// way the server does. Records with the same id are the same pipeline to Eden on one driver.
export const edenRecordKeyId = (cache: EdenCache, record: EdenRecord) => {
  const { data } = cache;
  const hash = crypto.createHash("sha256");
  if (record.isCompute) {
    hash.update(data.subarray(record.keyStart, record.keyStart + COMPUTE_KEY_SIZE));
    return `C${hash.digest("base64")}`;
  }

  const state = record.keyStart + STATE_OFFSET;
  const end = state + edenComparedStateSize(cache.version, data.readUInt32LE(state));
  if (edenHasDriverStamp(cache.version)) {
    const driverVersionAt = state + DRIVER_VERSION_OFFSET;
    hash.update(data.subarray(record.keyStart, driverVersionAt));
    hash.update(ZERO_DRIVER_VERSION);
    hash.update(data.subarray(driverVersionAt + 4, end));
  } else {
    hash.update(data.subarray(record.keyStart, end));
  }
  return `G${hash.digest("base64")}`;
};

// Whether Eden on the GPU and driver of this stamp loads a record: compute records fit every GPU, graphics records need
// the same features, driver id and (from version 18) driver version.
const fitsStamp = (cache: EdenCache, record: EdenRecord, stamp: EdenFullStamp) => {
  if (record.isCompute) return true;
  const recordStamp = edenRecordStamp(cache, record);
  return recordStamp.features === stamp.features
    && recordStamp.driverId === stamp.driverId
    && recordStamp.driverVersion === stamp.driverVersion;
};

export type EdenPoolCount = {
  total: number,
  graphics: number,
  compute: number,
  // Graphics records made for other GPUs or Eden versions, which the count leaves out.
  otherPoolGraphics: number
};

// The records of a cache that count for a pool: its graphics records made for the pool's GPUs and every compute record,
// each pipeline once. A cache of another version has none.
export const countEdenPoolRecords = (cache: EdenCache, pool: EdenPool | null): EdenPoolCount => {
  const result: EdenPoolCount = { total: 0, graphics: 0, compute: 0, otherPoolGraphics: 0 };
  if (!pool || cache.version !== pool.cacheVersion) {
    result.otherPoolGraphics = cache.graphicsCount;
    return result;
  }

  const seen = new Set<string>();
  cache.records.forEach(record => {
    const recordPool = edenRecordPool(cache, record);
    if (recordPool && !isSameEdenPool(recordPool, pool)) {
      result.otherPoolGraphics += 1;
      return;
    }
    const id = edenRecordKeyId(cache, record);
    if (seen.has(id)) return;
    seen.add(id);
    if (record.isCompute) result.compute += 1;
    else result.graphics += 1;
  });
  result.total = result.graphics + result.compute;
  return result;
};

export type EdenShareCache = {
  output: Buffer,
  pool: EdenPool,
  poolKey: string,
  records: number,
  graphics: number,
  compute: number,
  otherPoolGraphics: number,
  duplicates: number
};

// The cache EmuSAK shares for a game: the readable records of its pool (the pool of its newest graphics record) and its
// compute records, each pipeline once, in file order and byte for byte. Graphics records of other GPUs stay home.
export const buildEdenShareCache = (cache: EdenCache): EdenShareCache => {
  const pool = edenCachePool(cache);
  if (!pool) {
    throw new EdenCacheError("EDEN_CACHE_NO_GRAPHICS", `The cache has no graphics shaders (${cache.computeCount} compute), so there is nothing to share.`);
  }

  const seen = new Set<string>();
  const kept: EdenRecord[] = [];
  let otherPoolGraphics = 0;
  let duplicates = 0;
  let size = EDEN_CACHE_HEADER_SIZE;
  cache.records.forEach(record => {
    const recordPool = edenRecordPool(cache, record);
    if (recordPool && !isSameEdenPool(recordPool, pool)) {
      otherPoolGraphics += 1;
      return;
    }
    const id = edenRecordKeyId(cache, record);
    if (seen.has(id)) {
      duplicates += 1;
      return;
    }
    seen.add(id);
    kept.push(record);
    size += record.end - record.start;
  });

  const output = Buffer.alloc(size);
  let at = edenCacheHeader(pool.cacheVersion).copy(output, 0);
  kept.forEach(record => {
    at += cache.data.copy(output, at, record.start, record.end);
  });

  const check = readEdenCache(output);
  const graphics = kept.filter(record => !record.isCompute).length;
  if (check.records.length !== kept.length || check.graphicsCount !== graphics || !isSameEdenPool(edenCachePool(check), pool)) {
    throw new EdenCacheError("EDEN_CACHE_CHECK_FAILED", "The cache EmuSAK prepared for sharing did not read back as expected.");
  }

  return {
    output,
    pool,
    poolKey: edenPoolKey(pool),
    records: kept.length,
    graphics,
    compute: kept.length - graphics,
    otherPoolGraphics,
    duplicates
  };
};

export type EdenInstallPlan = {
  // The new cache, or null when the game's cache already has everything and needs no repair.
  output: Buffer | null,
  added: number,
  addedGraphics: number,
  addedCompute: number,
  // Downloaded records this computer's cache already has in a form Eden loads here.
  alreadyPresent: number,
  // Downloaded graphics records made for other GPUs, which Eden here would never load.
  notFit: number,
  // Downloaded graphics records whose driver id or version changed to this computer's.
  restamped: number,
  // Records of the game's cache that were kept, and the bytes of a damaged end that were dropped.
  keptRecords: number,
  trimmedBytes: number,
  totalRecords: number
};

const cacheVersionMismatch = (gameVersion: number | null, pcVersion: number) => new EdenCacheError(
  "EDEN_CACHE_VERSION_MISMATCH",
  `This game's cache is version ${gameVersion}, but Eden on this computer writes version ${pcVersion}.`,
  { gameVersion, pcVersion }
);

// Proves an install kept the game's readable records byte for byte, reads back cleanly with the expected number of
// records and the same version, and that every added record is the downloaded one with only its driver id and version
// changed to this computer's.
const verifyEdenInstall = (output: Buffer, base: Buffer, keptRecords: number, added: EdenRecord[], addedAt: number[], server: EdenCache, stamp: EdenFullStamp) => {
  const fail = (reason: string) => new EdenCacheError("EDEN_CACHE_CHECK_FAILED", `The new cache did not check out (${reason}).`);
  const merged = parseEdenCache(output);

  if (merged.errorCode) throw fail(`${merged.error} at byte ${merged.errorOffset}`);
  if (merged.version !== stamp.cacheVersion) throw fail(`version ${merged.version} instead of ${stamp.cacheVersion}`);
  if (merged.records.length !== keptRecords + added.length) throw fail(`expected ${keptRecords + added.length} shaders, found ${merged.records.length}`);
  if (!output.subarray(0, base.length).equals(base)) throw fail("the game's shaders changed");
  if (keptRecords > 0 && merged.records[keptRecords - 1].end !== base.length) throw fail("the game's shaders don't end where the new ones start");

  const stamped = edenHasDriverStamp(stamp.cacheVersion);
  added.forEach((record, index) => {
    const mergedRecord = merged.records[keptRecords + index];
    const length = record.end - record.start;
    if (mergedRecord.start !== addedAt[index] || mergedRecord.end - mergedRecord.start !== length || mergedRecord.isCompute !== record.isCompute) {
      throw fail("an added shader is not where it was written");
    }
    if (record.isCompute || !stamped) {
      if (!output.subarray(mergedRecord.start, mergedRecord.end).equals(server.data.subarray(record.start, record.end))) throw fail("an added shader changed");
      return;
    }

    const stampAt = record.keyStart - record.start + STATE_OFFSET + DRIVER_ID_OFFSET;
    const before = output.subarray(mergedRecord.start, mergedRecord.start + stampAt);
    const after = output.subarray(mergedRecord.start + stampAt + 8, mergedRecord.end);
    if (!before.equals(server.data.subarray(record.start, record.start + stampAt))
      || !after.equals(server.data.subarray(record.start + stampAt + 8, record.end))) {
      throw fail("an added shader changed");
    }
    if (!fitsStamp(merged, mergedRecord, stamp)) throw fail("an added shader is not stamped for this computer");
  });
};

// Adds the downloaded records of this computer's pool to a game's cache. The game's cache is kept byte for byte up to its
// first damaged record (a damaged end is dropped, as Eden would delete the whole file over it), and each downloaded
// record it doesn't have yet is appended in download order, stamped with this computer's driver id and version, which is
// all Eden needs to load it. A record only counts as present when the game's cache has it with this exact driver stamp,
// since Eden ignores records of another driver version. The result is read back and checked before it is returned.
export const planEdenInstall = (existingBytes: Buffer | null, server: EdenCache, stamp: EdenFullStamp, maxCacheBytes = MAX_EDEN_CACHE_BYTES): EdenInstallPlan => {
  const version = stamp.cacheVersion;
  if (server.errorCode || server.version !== version) {
    throw new EdenCacheError("EDEN_DOWNLOAD_INVALID", `The downloaded cache is not a clean version ${version} cache.`);
  }

  let base = edenCacheHeader(version);
  let existing: EdenCache | null = null;
  let trimmedBytes = 0;
  if (existingBytes && existingBytes.length > 0) {
    const parsed = parseEdenCache(existingBytes, maxEdenShaderCount(maxCacheBytes));
    if (parsed.errorCode === "EDEN_CACHE_TOO_LARGE" || existingBytes.length > maxCacheBytes) {
      throw new EdenCacheError("EDEN_CACHE_TOO_LARGE", "This game's cache is too large for EmuSAK.", { size: existingBytes.length });
    }
    if (parsed.errorCode === "INVALID_EDEN_CACHE") {
      // Not an Eden cache at all, or a cut-off header: Eden would delete it, so only its replacement is kept.
      trimmedBytes = existingBytes.length;
    } else if (parsed.version !== version) {
      throw cacheVersionMismatch(parsed.version, version);
    } else {
      existing = parsed;
      const readable = edenReadableLength(parsed);
      base = existingBytes.subarray(0, readable);
      trimmedBytes = existingBytes.length - readable;
    }
  }

  const have = new Set<string>();
  if (existing) {
    existing.records.forEach(record => {
      if (fitsStamp(existing, record, stamp)) have.add(edenRecordKeyId(existing, record));
    });
  }

  const plan: EdenInstallPlan = {
    output: null,
    added: 0,
    addedGraphics: 0,
    addedCompute: 0,
    alreadyPresent: 0,
    notFit: 0,
    restamped: 0,
    keptRecords: existing ? existing.records.length : 0,
    trimmedBytes,
    totalRecords: existing ? existing.records.length : 0
  };

  const added: EdenRecord[] = [];
  let outputBytes = base.length;
  server.records.forEach(record => {
    if (!record.isCompute) {
      const recordStamp = edenRecordStamp(server, record);
      if (recordStamp.features !== stamp.features || recordStamp.driverId !== stamp.driverId) {
        plan.notFit += 1;
        return;
      }
    }
    // The id reads the driver version as 0, so it is the same before and after the record is stamped for this computer.
    const id = edenRecordKeyId(server, record);
    if (have.has(id)) {
      plan.alreadyPresent += 1;
      return;
    }
    have.add(id);
    added.push(record);
    outputBytes += record.end - record.start;
    if (record.isCompute) plan.addedCompute += 1;
    else plan.addedGraphics += 1;
  });

  plan.added = plan.addedGraphics + plan.addedCompute;
  plan.totalRecords = plan.keptRecords + plan.added;
  if (outputBytes > maxCacheBytes || plan.totalRecords > maxEdenShaderCount(maxCacheBytes)) {
    throw new EdenCacheError("EDEN_CACHE_TOO_LARGE", `The new cache would be ${outputBytes} bytes, more than EmuSAK's limit of ${maxCacheBytes}.`, { size: outputBytes });
  }

  // Nothing to add and nothing to repair: the game's file (or the lack of one) stays as it is.
  if (plan.added === 0 && trimmedBytes === 0) {
    return plan;
  }

  const stamped = edenHasDriverStamp(version);
  const output = Buffer.alloc(outputBytes);
  let at = base.copy(output, 0);
  const addedAt: number[] = [];
  added.forEach(record => {
    addedAt.push(at);
    server.data.copy(output, at, record.start, record.end);
    if (stamped && !record.isCompute) {
      const state = at + record.keyStart - record.start + STATE_OFFSET;
      if (output.readUInt32LE(state + DRIVER_ID_OFFSET) !== stamp.driverId || output.readUInt32LE(state + DRIVER_VERSION_OFFSET) !== stamp.driverVersion) {
        plan.restamped += 1;
      }
      output.writeUInt32LE(stamp.driverId, state + DRIVER_ID_OFFSET);
      output.writeUInt32LE(stamp.driverVersion, state + DRIVER_VERSION_OFFSET);
    }
    at += record.end - record.start;
  });

  verifyEdenInstall(output, base, plan.keptRecords, added, addedAt, server, stamp);
  plan.output = output;
  return plan;
};

// ZIP files. Eden shaders travel as a ZIP holding exactly one file, vulkan.bin, read here with the server's checks.

const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_DIRECTORY_HEADER_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_FILE_HEADER_SIZE = 30;
const ZIP_CENTRAL_DIRECTORY_HEADER_SIZE = 46;
const ZIP_END_OF_CENTRAL_DIRECTORY_SIZE = 22;
const ZIP_MAX_ENTRIES = 16;
// A 32-bit ZIP field holding this means the real value is in a ZIP64 record, which no Eden cache needs.
const ZIP64_MARKER = 0xffffffff;
const ZIP_ENCRYPTED_FLAG = 1 << 0;
const ZIP_UTF8_NAME_FLAG = 1 << 11;
const ZIP_STORED = 0;
const ZIP_DEFLATED = 8;

let crcTable: Int32Array | null = null;

const makeCrcTable = () => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
};

// The ZIP CRC-32. zlib.crc32 needs Node 22, newer than the Node in this Electron.
export const crc32 = (data: Buffer, previous = 0) => {
  const table = crcTable || (crcTable = makeCrcTable());
  let crc = ~previous;
  for (let index = 0; index < data.length; index += 1) {
    crc = table[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
  }
  return ~crc >>> 0;
};

const zipError = (message: string) => new EdenCacheError("INVALID_EDEN_CACHE_ZIP", message);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const zipEntryBaseName = (name: string) => String(name).split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? "";

// Where a ZIP's end record starts: the last one in the file whose comment ends within the file, or -1.
const findEndOfCentralDirectory = (zip: Buffer) => {
  const last = zip.length - ZIP_END_OF_CENTRAL_DIRECTORY_SIZE;
  const first = Math.max(0, last - 0xffff);
  for (let offset = last; offset >= first; offset -= 1) {
    if (zip.readUInt32LE(offset) !== ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE) continue;
    if (offset + ZIP_END_OF_CENTRAL_DIRECTORY_SIZE + zip.readUInt16LE(offset + 20) <= zip.length) return offset;
  }
  return -1;
};

type ZipEntry = {
  name: string,
  nameBytes: Buffer,
  flags: number,
  method: number,
  crc: number,
  compressedSize: number,
  size: number,
  localHeader: number
};

// The vulkan.bin entry of a ZIP, found through the ZIP's own directory: exactly one entry, named vulkan.bin, at the root,
// not encrypted, stored or deflated, within the size limit, and its data inside the file. Nothing is unpacked here, so a
// ZIP that claims too much is turned away before any memory is spent on it.
const findEdenZipEntry = (zip: Buffer, maxCacheBytes: number) => {
  const end = findEndOfCentralDirectory(zip);
  if (end < 0) throw zipError("The download is not a ZIP file.");
  const entryCount = zip.readUInt16LE(end + 10);
  if (entryCount > ZIP_MAX_ENTRIES) throw zipError(`The ZIP holds ${entryCount} entries. It must hold only ${EDEN_CACHE_FILE_NAME}.`);

  const unreadable = (why: string) => zipError(`The ZIP can't be read (${why}).`);
  const directorySize = zip.readUInt32LE(end + 12);
  const directoryStart = zip.readUInt32LE(end + 16);
  const directoryEnd = directoryStart + directorySize;
  if (zip.readUInt16LE(end + 4) !== 0 || zip.readUInt16LE(end + 6) !== 0 || zip.readUInt16LE(end + 8) !== entryCount) {
    throw unreadable("it is split into parts");
  }
  if (directorySize === ZIP64_MARKER || directoryStart === ZIP64_MARKER) throw unreadable("ZIP64 is not supported");
  if (directoryEnd > end) throw unreadable("its directory is outside the file");

  const entries: ZipEntry[] = [];
  let cursor = directoryStart;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + ZIP_CENTRAL_DIRECTORY_HEADER_SIZE > directoryEnd || zip.readUInt32LE(cursor) !== ZIP_CENTRAL_DIRECTORY_HEADER_SIGNATURE) {
      throw unreadable("its directory is damaged");
    }
    const flags = zip.readUInt16LE(cursor + 8);
    const nameStart = cursor + ZIP_CENTRAL_DIRECTORY_HEADER_SIZE;
    const nameBytes = zip.subarray(nameStart, nameStart + zip.readUInt16LE(cursor + 28));
    const next = nameStart + nameBytes.length + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
    if (next > directoryEnd) throw unreadable("its directory is damaged");
    entries.push({
      name: nameBytes.toString(flags & ZIP_UTF8_NAME_FLAG ? "utf8" : "latin1"),
      nameBytes,
      flags,
      method: zip.readUInt16LE(cursor + 10),
      crc: zip.readUInt32LE(cursor + 16),
      compressedSize: zip.readUInt32LE(cursor + 20),
      size: zip.readUInt32LE(cursor + 24),
      localHeader: zip.readUInt32LE(cursor + 42),
    });
    cursor = next;
  }
  if (cursor !== directoryEnd) throw unreadable("its directory is damaged");

  if (entries.some(entry => zipEntryBaseName(entry.name) === EDEN_DRIVER_CACHE_FILE_NAME)) {
    throw new EdenCacheError(
      "EDEN_DRIVER_CACHE_NOT_ALLOWED",
      `${EDEN_DRIVER_CACHE_FILE_NAME} is Eden's driver cache, which only works with one exact GPU driver and is never shared.`
    );
  }
  if (entries.length !== 1 || entries[0].name !== EDEN_CACHE_FILE_NAME) {
    const found = entries.length ? entries.map(entry => entry.name).join(", ") : "nothing";
    throw zipError(`The ZIP must hold exactly one file, ${EDEN_CACHE_FILE_NAME}, at its root. It holds: ${found}.`);
  }

  const entry = entries[0];
  if (entry.flags & ZIP_ENCRYPTED_FLAG) throw zipError(`${EDEN_CACHE_FILE_NAME} is encrypted.`);
  if (entry.method !== ZIP_STORED && entry.method !== ZIP_DEFLATED) {
    throw zipError(`${EDEN_CACHE_FILE_NAME} uses compression method ${entry.method}.`);
  }
  if (entry.size > maxCacheBytes) {
    throw new EdenCacheError(
      "EDEN_CACHE_TOO_LARGE",
      `${EDEN_CACHE_FILE_NAME} is ${entry.size} bytes, more than EmuSAK's limit of ${maxCacheBytes}.`,
      { size: entry.size, maxCacheBytes }
    );
  }
  if (entry.size === ZIP64_MARKER || entry.compressedSize === ZIP64_MARKER || entry.localHeader === ZIP64_MARKER) {
    throw unreadable("ZIP64 is not supported");
  }
  if (entry.size < EDEN_CACHE_HEADER_SIZE) throw new EdenCacheError("INVALID_EDEN_CACHE", `${EDEN_CACHE_FILE_NAME} is empty or too small.`);

  const local = entry.localHeader;
  if (local + ZIP_LOCAL_FILE_HEADER_SIZE > directoryStart || zip.readUInt32LE(local) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE) {
    throw unreadable(`the header of ${EDEN_CACHE_FILE_NAME} is damaged`);
  }
  const localName = zip.subarray(local + ZIP_LOCAL_FILE_HEADER_SIZE, local + ZIP_LOCAL_FILE_HEADER_SIZE + zip.readUInt16LE(local + 26));
  const dataStart = local + ZIP_LOCAL_FILE_HEADER_SIZE + localName.length + zip.readUInt16LE(local + 28);
  const dataEnd = dataStart + entry.compressedSize;
  if (!localName.equals(entry.nameBytes) || dataEnd > directoryStart) throw unreadable(`the header of ${EDEN_CACHE_FILE_NAME} is damaged`);
  if (entry.method === ZIP_STORED && entry.compressedSize !== entry.size) {
    throw zipError(`${EDEN_CACHE_FILE_NAME} is stored as ${entry.compressedSize} bytes, but the ZIP declares ${entry.size}.`);
  }
  return { entry, compressed: zip.subarray(dataStart, dataEnd) };
};

const crcMismatch = () => zipError(`${EDEN_CACHE_FILE_NAME} is damaged: its CRC-32 does not match the ZIP's.`);

const inflateRaw = (input: Buffer, maxOutputLength: number) => new Promise<Buffer>((resolve, reject) => {
  zlib.inflateRaw(input, { maxOutputLength }, (error, result) => (error ? reject(error) : resolve(result)));
});

const deflateRaw = (input: Buffer) => new Promise<Buffer>((resolve, reject) => {
  zlib.deflateRaw(input, (error, result) => (error ? reject(error) : resolve(result)));
});

// The vulkan.bin of a ZIP holding exactly that one file at its root. Its size is capped twice: the size the ZIP declares
// must be within maxCacheBytes, and unpacking stops as soon as it would produce more than that, so a ZIP that hides more
// data than it declares fails instead of filling memory. Its CRC-32 must match too.
export const readEdenCacheZip = async (zip: Buffer, maxCacheBytes = MAX_EDEN_CACHE_BYTES): Promise<Buffer> => {
  const { entry, compressed } = findEdenZipEntry(zip, maxCacheBytes);
  if (entry.method === ZIP_STORED) {
    if (crc32(compressed) !== entry.crc) throw crcMismatch();
    return compressed;
  }

  let data: Buffer;
  try {
    data = await inflateRaw(compressed, entry.size);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw zipError(`${EDEN_CACHE_FILE_NAME} unpacks to more than the ${entry.size} bytes the ZIP declares.`);
    }
    throw zipError(`${EDEN_CACHE_FILE_NAME} can't be unpacked (${errorText(error)}).`);
  }
  if (data.length !== entry.size) throw zipError(`${EDEN_CACHE_FILE_NAME} unpacks to ${data.length} bytes, but the ZIP declares ${entry.size}.`);
  if (crc32(data) !== entry.crc) throw crcMismatch();
  return data;
};

// The local time in a ZIP header's MS-DOS date and time fields.
const dosDateTime = (now = new Date()) => {
  const year = Math.min(Math.max(now.getFullYear(), 1980), 2107);
  return {
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
  };
};

type ZipEntryFields = { time: number, date: number, crc: number, compressedSize: number, size: number, nameLength: number };

// The fields a local header and a directory entry share, from "version needed" to the name's length.
const writeZipEntryFields = (zip: Buffer, at: number, fields: ZipEntryFields) => {
  zip.writeUInt16LE(20, at);
  zip.writeUInt16LE(0, at + 2);
  zip.writeUInt16LE(ZIP_DEFLATED, at + 4);
  zip.writeUInt16LE(fields.time, at + 6);
  zip.writeUInt16LE(fields.date, at + 8);
  zip.writeUInt32LE(fields.crc, at + 10);
  zip.writeUInt32LE(fields.compressedSize, at + 14);
  zip.writeUInt32LE(fields.size, at + 18);
  zip.writeUInt16LE(fields.nameLength, at + 22);
};

// A ZIP holding just vulkan.bin, deflated, laid out like the server's own: local header, data, directory, end record.
export const writeEdenCacheZip = async (data: Buffer): Promise<Buffer> => {
  const tooLarge = () => new EdenCacheError("EDEN_CACHE_TOO_LARGE", `A ${data.length}-byte cache is too large for a ZIP without ZIP64.`, { size: data.length });
  if (data.length >= ZIP64_MARKER) throw tooLarge();
  const compressed = await deflateRaw(data);
  const name = Buffer.from(EDEN_CACHE_FILE_NAME, "ascii");
  const times = dosDateTime();
  const fields: ZipEntryFields = { time: times.time, date: times.date, crc: crc32(data), compressedSize: compressed.length, size: data.length, nameLength: name.length };
  const dataStart = ZIP_LOCAL_FILE_HEADER_SIZE + name.length;
  const directoryStart = dataStart + compressed.length;
  if (directoryStart >= ZIP64_MARKER) throw tooLarge();
  const directorySize = ZIP_CENTRAL_DIRECTORY_HEADER_SIZE + name.length;
  const end = directoryStart + directorySize;
  const zip = Buffer.alloc(end + ZIP_END_OF_CENTRAL_DIRECTORY_SIZE);

  zip.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIGNATURE, 0);
  writeZipEntryFields(zip, 4, fields);
  name.copy(zip, ZIP_LOCAL_FILE_HEADER_SIZE);
  compressed.copy(zip, dataStart);

  zip.writeUInt32LE(ZIP_CENTRAL_DIRECTORY_HEADER_SIGNATURE, directoryStart);
  zip.writeUInt16LE(20, directoryStart + 4);
  writeZipEntryFields(zip, directoryStart + 6, fields);
  name.copy(zip, directoryStart + ZIP_CENTRAL_DIRECTORY_HEADER_SIZE);

  zip.writeUInt32LE(ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE, end);
  zip.writeUInt16LE(1, end + 8);
  zip.writeUInt16LE(1, end + 10);
  zip.writeUInt32LE(directorySize, end + 12);
  zip.writeUInt32LE(directoryStart, end + 16);
  return zip;
};
