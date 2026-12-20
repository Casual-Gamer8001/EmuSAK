import semver from "semver";

// The release list rather than GitHub's "Latest" release, which may be an older release kept for older versions' updater.
export const RELEASES_PAGE_URL = "https://github.com/Casual-Gamer8001/EmuSAK/releases";

export interface ReleaseAsset {
  name: string;
  size: number;
  downloadUrl: string;
  digest?: string;
}

export interface ReleaseInfo {
  version: string;
  pageUrl: string;
  assets: ReleaseAsset[];
}

// The parts of a GitHub release (from the release list, or a single release) the updater reads.
export interface GithubReleaseJson {
  tag_name?: unknown;
  html_url?: unknown;
  assets?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

interface GithubAssetJson {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
  digest?: unknown;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const CHECKSUM_ASSET_PATTERN = /^SHA256SUMS(\.txt)?$/i;

export const parseRelease = (json: GithubReleaseJson): ReleaseInfo => {
  const tag = String(json?.tag_name || "");
  const version = semver.valid(semver.clean(tag));

  if (!version) {
    throw new Error(`The latest release tag "${tag}" is not a valid version.`);
  }

  const assets: ReleaseAsset[] = (Array.isArray(json.assets) ? json.assets as GithubAssetJson[] : []).map((asset) => ({
    name: String(asset?.name || ""),
    size: Number(asset?.size) || 0,
    downloadUrl: String(asset?.browser_download_url || ""),
    digest: typeof asset?.digest === "string" ? asset.digest : undefined
  }));

  return {
    version,
    pageUrl: typeof json.html_url === "string" ? json.html_url : RELEASES_PAGE_URL,
    assets
  };
};

// Release downloads are named RyuSAK-<version>-…, which older versions look for when they update. A later release may
// name them EmuSAK-<version>-…, so both are accepted.
export const getPlatformAssetPattern = (platform: string, arch: string): RegExp | null => {
  if (platform === "win32") {
    return /^(?:RyuSAK|EmuSAK)-(.+)-Setup\.exe$/i;
  }

  if (platform === "linux" && arch === "x64") {
    return /^(?:RyuSAK|EmuSAK)-(.+)-steamdeck-linux-x64\.zip$/i;
  }

  return null;
};

// The asset has to be built for the release it is attached to (MDPro4 checks its version marker the same way).
const findReleaseAsset = (release: ReleaseInfo, pattern: RegExp) => release.assets.find((item) => {
  const match = pattern.exec(item.name);
  return !!match && semver.valid(match[1]) === release.version;
});

export const selectReleaseAsset = (release: ReleaseInfo, pattern: RegExp) => {
  const asset = findReleaseAsset(release, pattern);

  if (!asset) {
    throw new Error(`The v${release.version} release does not include an EmuSAK download for this platform.`);
  }

  if (!/^https?:\/\//i.test(asset.downloadUrl)) {
    throw new Error(`The download link for ${asset.name} is not valid.`);
  }

  return asset;
};

// The newest release in GitHub's release list, or the release itself when the feed is a single release (such as a
// local test feed). The list is read instead of GitHub's "Latest" release, because a later release may be published
// without that mark: older versions only read "Latest", so it can stay on a release they are able to install.
// With a pattern, a newer release without a download for this platform is passed over.
export const pickNewestRelease = (json: unknown, pattern: RegExp | null): ReleaseInfo => {
  const releases: ReleaseInfo[] = [];
  let firstError: unknown = null;

  (Array.isArray(json) ? json : [json]).forEach((item: GithubReleaseJson) => {
    if (!item || typeof item !== "object" || item.draft === true || item.prerelease === true) {
      return;
    }

    try {
      releases.push(parseRelease(item));
    } catch (error) {
      firstError = firstError || error;
    }
  });

  if (releases.length === 0) {
    throw firstError || new Error("The release feed doesn't list any release.");
  }

  const newestOf = (list: ReleaseInfo[]) => list.reduce((newest, release) => (semver.gt(release.version, newest.version) ? release : newest));
  const installable = pattern ? releases.filter((release) => !!findReleaseAsset(release, pattern)) : releases;
  return newestOf(installable.length > 0 ? installable : releases);
};

export const parseChecksumFile = (text: string) => {
  const checksums = new Map<string, string>();

  text.split(/\r?\n/).forEach((line) => {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
    if (match) {
      checksums.set(match[2], match[1].toLowerCase());
    }
  });

  return checksums;
};

// GitHub publishes a SHA-256 digest for every release asset, and releases also ship SHA256SUMS.txt.
// Without either, the update is refused rather than installed unverified.
export const resolveExpectedSha256 = async (release: ReleaseInfo, asset: ReleaseAsset, fetchText: (url: string) => Promise<string>) => {
  const digest = (asset.digest || "").trim().toLowerCase();

  if (digest.indexOf("sha256:") === 0 && SHA256_PATTERN.test(digest.slice(7))) {
    return { sha256: digest.slice(7), source: "GitHub asset digest" };
  }

  const checksumAsset = release.assets.find((item) => CHECKSUM_ASSET_PATTERN.test(item.name));
  if (checksumAsset) {
    const sha256 = parseChecksumFile(await fetchText(checksumAsset.downloadUrl)).get(asset.name);
    if (sha256 && SHA256_PATTERN.test(sha256)) {
      return { sha256, source: checksumAsset.name };
    }
  }

  throw new Error(`The v${release.version} release doesn't publish a SHA-256 checksum for ${asset.name}, so EmuSAK can't verify it. Please download the update from GitHub instead.`);
};
