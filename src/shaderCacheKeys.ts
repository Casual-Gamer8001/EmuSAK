// A Ryubing shader cache key, such as "guest-65537_shared-65538_codegen-7354", names the cache's file format (the guest
// and shared parts) and the cache version Ryubing wrote it with (the codegen part).
const cacheFormatOf = (cacheKey?: string | null) => /^(guest-\d+_shared-\d+)_codegen-\d+$/.exec(cacheKey || "")?.[1] ?? null;

// The cache a game's Download button gets, from the game's main cache on the server and the cache version that fits the
// user's Ryubing (the game's own cache, otherwise the newest cache on the computer). Ryubing reads a cache of any version
// in its own format: the first time the game starts, it rebuilds every downloaded shader for its own version anyway. So
// the main cache wins whenever it's in the same format, whatever its version, and otherwise it's the cache for that
// version. Null when there's no version to go by.
export const ryubingDownloadCacheKey = (mainCacheKey: string | null | undefined, yourCacheKey: string | null | undefined): string | null => {
  if (!yourCacheKey) return null;
  const yourFormat = cacheFormatOf(yourCacheKey);
  return yourFormat && cacheFormatOf(mainCacheKey) === yourFormat ? mainCacheKey : yourCacheKey;
};
