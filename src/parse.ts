/**
 * HLS / M3U8 播放列表解析器。
 *
 * Parses M3U8 playlists according to RFC 8216 (HTTP Live Streaming),
 * including support for:
 * - Master Playlists (EXT-X-STREAM-INF, EXT-X-I-FRAME-STREAM-INF, etc.)
 * - Media Playlists (Media Segments, Encryption Keys, etc.)
 * - LL-HLS / Low-Latency HLS (EXT-X-PART, EXT-X-PRELOAD-HINT,
 *   EXT-X-SERVER-CONTROL, EXT-X-SKIP, EXT-X-RENDITION-REPORT, etc.)
 * - Relative URL resolution
 * - Automatic protocol version detection
 * - Variable substitution (EXT-X-DEFINE)
 *
 * Usage:
 *   import { parse } from '@skax/hls-parse';
 *   const playlist = parser(m3u8Content);
 *   // With URL resolution:
 *   const playlist = parser(m3u8Content, { uri: 'https://example.com/playlist.m3u8' });
 *
 * @see https://datatracker.ietf.org/doc/html/rfc8216
 */

import {
  Byterange,
  CustomTagParser,
  DateRange,
  Key,
  MasterPlaylist,
  MediaInitializationSection,
  MediaPlaylist,
  ParserOptions,
  PartialSegment,
  PrefetchSegment,
  Rendition,
  Segment,
  SessionData,
  Variant,
} from "./types";
import * as utils from "./utils";
import * as T from "./constants";

// ---------------------------------------------------------------------------
// Internal types — 内部类型
// ---------------------------------------------------------------------------

/** 内部标签类别 / Internal tag category for grouping tags */
export type TagCategory = "Basic" | "Segment" | "MasterPlaylist" | "MediaPlaylist" | "MediaorMasterPlaylist" | "Unknown";

/** 内部解析属性映射 / Internal parsed attribute map — values are dynamically typed from M3U8 parsing */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TagAttributes = Record<string, any>;

/** 解析后的标签表示 / Parsed tag representation */
interface Tag {
  name: string;
  category: TagCategory;
  value: unknown;
  attributes: TagAttributes;
  dateRange?: DateRange;
}

/** 播放列表中的一行 / A line in the playlist - either a parsed tag or a URI string */
type Line = string | Tag;

/** 内部解析状态 / Internal parsing state */
interface ParseState {
  isMasterPlaylist?: boolean;
  hasMap: boolean;
  targetDuration: number;
  compatibleVersion: number;
  isClosedCaptionsNone: boolean;
  hash: Record<string, boolean>;
  /** 来自 ParserOptions 的自定义标签解析器 / Custom tag parsers from ParserOptions */
  customParsers?: Record<string, CustomTagParser>;
  onError?: ParserOptions["onError"];
}

// ---------------------------------------------------------------------------
// Tag category classification — 标签分类
// ---------------------------------------------------------------------------

/**
 * Determines the category of an HLS tag based on RFC 8216.
 * Categories determine which playlist type the tag belongs to.
 *
 * 根据 RFC 8216 判断 HLS tag 的分类。
 * 分类决定了该 tag 属于哪种播放列表类型。
 */
function getTagCategory(tagName: string): TagCategory {
  switch (tagName) {
    // ── Basic Tags ──────────────────────────────────────────────
    case T.EXTM3U:
    case T.EXT_X_VERSION:
    case T.EXT_X_CONTENT_STEERING:
      return "Basic";

    // ── Media Segment Tags ──────────────────────────────────────
    case T.EXTINF:
    case T.EXT_X_BYTERANGE:
    case T.EXT_X_DISCONTINUITY:
    case T.EXT_X_PREFETCH_DISCONTINUITY:
    case T.EXT_X_KEY:
    case T.EXT_X_MAP:
    case T.EXT_X_PROGRAM_DATE_TIME:
    case T.EXT_X_DATERANGE:
    case T.EXT_X_CUE_OUT:
    case T.EXT_X_CUE_IN:
    case T.EXT_X_CUE_OUT_CONT:
    case T.EXT_X_CUE:
    case T.EXT_OATCLS_SCTE35:
    case T.EXT_X_ASSET:
    case T.EXT_X_SCTE35:
    case T.EXT_X_PART:
    case T.EXT_X_PRELOAD_HINT:
    case T.EXT_X_GAP:
      return "Segment";

    // 自定义标签 / Custom tags
    case T.EXT_X_DEVICE_TIME:
      return "Segment";

    // RFC 8216bis 扩展 / RFC 8216bis
    case T.EXT_X_BITRATE:
      return "MediaPlaylist";

    // ── Media Playlist Tags ─────────────────────────────────────
    case T.EXT_X_TARGETDURATION:
    case T.EXT_X_ALLOW_CACHE:
    case T.EXT_X_MEDIA_SEQUENCE:
    case T.EXT_X_DISCONTINUITY_SEQUENCE:
    case T.EXT_X_ENDLIST:
    case T.EXT_X_PLAYLIST_TYPE:
    case T.EXT_X_I_FRAMES_ONLY:
    case T.EXT_X_SERVER_CONTROL:
    case T.EXT_X_PART_INF:
    case T.EXT_X_PREFETCH:
    case T.EXT_X_RENDITION_REPORT:
    case T.EXT_X_SKIP:
      return "MediaPlaylist";

    // ── Master Playlist Tags ────────────────────────────────────
    case T.EXT_X_MEDIA:
    case T.EXT_X_STREAM_INF:
    case T.EXT_X_I_FRAME_STREAM_INF:
    case T.EXT_X_SESSION_DATA:
    case T.EXT_X_SESSION_KEY:
      return "MasterPlaylist";

    // ── Media-or-Master Tags ────────────────────────────────────
    case T.EXT_X_INDEPENDENT_SEGMENTS:
    case T.EXT_X_START:
    case T.EXT_X_DEFINE:
      return "MediaorMasterPlaylist";

    default:
      // 未知标签 — 按 RFC 8216 要求应忽略 / Unknown tag — MUST be ignored per RFC
      return "Unknown";
  }
}

// ---------------------------------------------------------------------------
// Tag parameter parsers — 标签参数解析器 — all moved to utils.ts
// Use utils.parseEXTINF, utils.parseAttributeList, utils.parseTagParam, etc.
// ---------------------------------------------------------------------------

/**
 * 根据 Key 属性更新兼容版本号。
 *
 * Updates compatible version based on Key attributes.
 */
function setCompatibleVersionOfKey(params: ParseState, attributes: TagAttributes) {
  if (attributes["IV"] && params.compatibleVersion < 2) {
    params.compatibleVersion = 2;
  }
  if ((attributes["KEYFORMAT"] || attributes["KEYFORMATVERSIONS"]) && params.compatibleVersion < 5) {
    params.compatibleVersion = 5;
  }
}

// 已移至 utils.ts / parseAttributeList, splitTag, parseTagParam — all moved to utils.ts

/**
 * Reports mixed tags when a playlist contains both
 * media and master playlist tags.
 *
 * 当播放列表同时包含 Media 和 Master 标签时报告混合标签问题。
 */
function MIXEDTAGS(params: ParseState) {
  utils.INVALIDPLAYLIST("The file contains both media and master playlist tags.", params.onError);
}

// ---------------------------------------------------------------------------
// Tag line parsing — 标签行解析
// ---------------------------------------------------------------------------

/**
 * Parses a single tag line and determines its category.
 *
 * 解析单个 tag 行并判断其分类。
 */
function parseTag(line: string, params: ParseState): Tag | null {
  const [name, param] = utils.splitTag(line);
  const category = getTagCategory(name);
  CHECKTAGCATEGORY(category, params);
  if (category === "Unknown") {
    // 如有注册自定义解析器则使用 / 否则传递原始值 / If a custom parser is registered, use it; otherwise pass raw value.
    // 检测属性列表语法 / 在第一个逗号前包含 = / Detect attribute-list syntax (contains = before first comma) for proper parsing.
    const looksLikeAttrs = param && /^[A-Z0-9-]+=/.test(param);
    const [value, attributes] = looksLikeAttrs ? [null, utils.parseAttributeList(param, params.onError)] : utils.parseTagParam(name, param, params.onError);
    let customResult: unknown = value ?? param;
    if (params.customParsers && params.customParsers[name]) {
      customResult = params.customParsers[name](name, value ?? param, attributes || {});
    }
    return {
      name,
      category,
      value: customResult,
      attributes: attributes || {},
    };
  }
  // Media playlist tags (except RENDITION-REPORT and PREFETCH) must be unique
  // 媒体播放列表标签（RENDITION-REPORT 和 PREFETCH 除外）同一类型只能出现一次
  if (category === "MediaPlaylist" && name !== T.EXT_X_RENDITION_REPORT && name !== T.EXT_X_PREFETCH) {
    if (params.hash[name]) {
      utils.INVALIDPLAYLIST("There MUST NOT be more than one Media Playlist tag of each type in any Media Playlist", params.onError);
    }
    params.hash[name] = true;
  }
  const [value, attributes] = utils.parseTagParam(name, param, params.onError);
  return { name, category, value, attributes: attributes || {} };
}

/**
 * Checks that the tag category is consistent with the playlist type.
 * Ensures master and media tags aren't mixed.
 *
 * 检查 tag 分类是否与播放列表类型一致。
 * 确保 Master 和 Media 标签不会混用。
 *
 * Logic / 逻辑:
 *   - Segment / MediaPlaylist → 设定 isMasterPlaylist = false
 *   - MasterPlaylist          → 设定 isMasterPlaylist = true
 *   - 如果已设定为相反类型 → 报告 MIXEDTAGS 错误
 *   - Basic / MediaorMasterPlaylist / Unknown → 不改变判定
 */
function CHECKTAGCATEGORY(category: TagCategory, params: ParseState) {
  if (category === "Segment" || category === "MediaPlaylist") {
    // 媒体标签 → 判定为 Media Playlist / Media tag → determined as Media Playlist
    if (params.isMasterPlaylist === undefined) {
      params.isMasterPlaylist = false;
      return;
    }
    if (params.isMasterPlaylist) {
      MIXEDTAGS(params); // 之前判定为 Master，现在出现媒体标签 → 混用 / Previously determined as Master, now media tag appears → mixed
    }
    return;
  }
  if (category === "MasterPlaylist") {
    // 主播放列表标签 → 判定为 Master Playlist / Master playlist tag → determined as Master Playlist
    if (params.isMasterPlaylist === undefined) {
      params.isMasterPlaylist = true;
      return;
    }
    if (params.isMasterPlaylist === false) {
      MIXEDTAGS(params); // 之前判定为 Media，现在出现主列表标签 → 混用 / Previously determined as Media, now master tag appears → mixed
    }
  }
  // Basic / MediaorMasterPlaylist / Unknown → 不改变类型判定 / Basic / MediaorMasterPlaylist / Unknown → do not change type determination
}

// ---------------------------------------------------------------------------
// Lexical analysis (line-by-line parsing) — 词法分析（逐行解析）
// ---------------------------------------------------------------------------

/**
 * 对原始播放列表文本执行初始词法解析。
 *
 * Performs the initial lexical parsing of the raw playlist text.
 * Splits into lines, categorizes tags, and returns an array of Lines.
 */
function lexicalParser(text: string, params: ParseState): Line[] {
  const lines: Line[] = [];

  // 去除 UTF-8 BOM / Strip UTF-8 BOM if present (RFC 8216 §4.1: MUST NOT contain BOM)
  let lineStart = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (lineStart <= text.length) {
    const lineEnd = text.indexOf("\n", lineStart);
    const rawLine = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
    // 去除空白 / V8 优化：创建新字符串 / Trim whitespace (V8 optimization: create a new string)
    const line = rawLine.trim();
    if (!line) {
      // 空行 — 跳过 / Empty line - skip
    } else if (line.startsWith("#")) {
      if (line.startsWith("#EXT")) {
        // 标签行 / Tag line
        const tag = parseTag(line, params);
        if (tag) {
          lines.push(tag);
        }
      }
      // 注释行（##... 或其他）— 跳过 / Comment line (##... or other) - skip
    } else {
      // URI 行 / URI line
      lines.push(line);
    }

    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }

  // 验证第一行必须是 EXTM3U / Validate that the first line is EXTM3U
  if (lines.length === 0 || typeof lines[0] !== "object" || (lines[0] as Tag).name !== T.EXTM3U) {
    utils.INVALIDPLAYLIST("The EXTM3U tag MUST be the first line.", params.onError);
  }

  return lines;
}

// ---------------------------------------------------------------------------
// Master Playlist parsing — 主播放列表解析
// ---------------------------------------------------------------------------

/**
 * 从 EXT-X-MEDIA 标签解析出 Rendition 对象。
 *
 * Parses a Rendition from an EXT-X-MEDIA tag.
 */
function parseRendition(tag: Tag): Rendition {
  const attrs = tag.attributes;
  return {
    type: attrs["TYPE"],
    uri: attrs["URI"],
    groupId: attrs["GROUP-ID"],
    language: attrs["LANGUAGE"],
    assocLanguage: attrs["ASSOC-LANGUAGE"],
    name: attrs["NAME"],
    isDefault: attrs["DEFAULT"],
    autoselect: attrs["AUTOSELECT"],
    forced: attrs["FORCED"],
    instreamId: attrs["INSTREAM-ID"],
    characteristics: attrs["CHARACTERISTICS"],
    channels: attrs["CHANNELS"],
    pathwayId: attrs["PATHWAY-ID"],
  };
}

/**
 * 验证 Variant 属性引用的 rendition 组是否有效。
 *
 * Validates that variant attributes reference valid rendition groups.
 */
function matchTypes(attrs: TagAttributes, variant: Variant, params: ParseState) {
  for (const type of ["AUDIO", "VIDEO", "SUBTITLES", "CLOSED-CAPTIONS"]) {
    if (type === "CLOSED-CAPTIONS" && attrs[type] === "NONE") {
      params.isClosedCaptionsNone = true;
      variant.closedCaptions = [];
    }
    // 非 NONE 属性值由 parseVariant 的媒体组匹配预验证 / Non-NONE attribute values are pre-validated by parseVariant's media group matching
  }
}

/**
 * 从 EXT-X-STREAM-INF 或 EXT-X-I-FRAME-STREAM-INF 解析出变体流。
 *
 * Parses a Variant Stream from EXT-X-STREAM-INF or EXT-X-I-FRAME-STREAM-INF.
 *
 * @param mediaGroups — 预索引的 Map<TYPE, Map<GROUP-ID, Rendition[]>>
 */
function parseVariant(variantAttrs: TagAttributes, uri: string, iFrameOnly: boolean, params: ParseState, mediaGroups: Map<string, Map<string, Rendition[]>>): Variant {
  const variant: Variant = {
    uri,
    bandwidth: variantAttrs["BANDWIDTH"],
    averageBandwidth: variantAttrs["AVERAGE-BANDWIDTH"],
    score: variantAttrs["SCORE"],
    codecs: variantAttrs["CODECS"],
    resolution: variantAttrs["RESOLUTION"],
    frameRate: variantAttrs["FRAME-RATE"],
    hdcpLevel: variantAttrs["HDCP-LEVEL"],
    allowedCpc: variantAttrs["ALLOWED-CPC"],
    videoRange: variantAttrs["VIDEO-RANGE"],
    stableVariantId: variantAttrs["STABLE-VARIANT-ID"],
    pathwayId: variantAttrs["PATHWAY-ID"] || variantAttrs["STABLE-PATHWAY-ID"],
    programId: variantAttrs["PROGRAM-ID"],
    isIFrameOnly: iFrameOnly,
  };

  // 使用预索引映射关联匹配的 rendition / O(1) 每组 / Attach matching renditions using pre-indexed map (O(1) per group)
  for (const type of ["AUDIO", "VIDEO", "SUBTITLES", "CLOSED-CAPTIONS"]) {
    const attrsGroupId = variantAttrs[type];
    if (!attrsGroupId) continue;
    const typeMap = mediaGroups.get(type);
    if (!typeMap) continue;
    const renditions = typeMap.get(attrsGroupId);
    if (renditions) {
      for (const r of renditions) {
        addRenditionToList(variant, r, type);
      }
    }
  }

  matchTypes(variantAttrs, variant, params);
  return variant;
}

/** 将已解析的 Rendition 添加到 Variant 列表中 / Add an already-parsed Rendition to a variant's list */
function addRenditionToList(variant: Variant, rendition: Rendition, type: string) {
  const key = utils.camelify(type) as "audio" | "video" | "subtitles" | "closedCaptions";
  let renditions = variant[key];
  if (!renditions) {
    renditions = [];
    variant[key] = renditions;
  }
  renditions.push(rendition);
}

/**
 * 比较两个 Key 对象是否相等。
 *
 * Compares two Key objects for equality.
 */
function sameKey(key1: Key, key2: Key): boolean {
  if (key1.method !== key2.method) return false;
  if (key1.uri !== key2.uri) return false;
  if (key1.iv) {
    if (!key2.iv) return false;
    if (key1.iv.byteLength !== key2.iv.byteLength) return false;
    for (let i = 0; i < key1.iv.byteLength; i++) {
      if (key1.iv[i] !== key2.iv[i]) return false;
    }
  } else if (key2.iv) {
    return false;
  }
  if (key1.format !== key2.format) return false;
  if (key1.formatVersion !== key2.formatVersion) return false;
  return true;
}

/**
 * 将 EXT-X-MEDIA 标签预索引为 Map<TYPE, Map<GROUP-ID, Rendition[]>>。
 *
 * Pre-index EXT-X-MEDIA tags into Map<TYPE, Map<GROUP-ID, Rendition[]>>.
 * This allows O(1) lookup when attaching renditions to variants,
 * replacing the previous O(V × N) per-variant scan.
 */
function buildMediaGroupIndex(lines: Line[], params: ParseState): Map<string, Map<string, Rendition[]>> {
  const index = new Map<string, Map<string, Rendition[]>>();
  for (const line of lines) {
    if (typeof line === "object" && line.name === T.EXT_X_MEDIA) {
      const rendition = parseRendition(line);
      const type = rendition.type;
      const groupId = rendition.groupId;
      if (!type || !groupId) {
        utils.INVALIDPLAYLIST("EXT-X-MEDIA TYPE attribute is REQUIRED.", params.onError);
      }
      let typeMap = index.get(type);
      if (!typeMap) {
        typeMap = new Map();
        index.set(type, typeMap);
      }
      let group = typeMap.get(groupId);
      if (!group) {
        group = [];
        typeMap.set(groupId, group);
      }
      // 验证唯一性 / 同一 GROUP 中 NAME 必须唯一 / Validate uniqueness (same GROUP, same NAME)
      if (group.some((r) => r.name === rendition.name)) {
        utils.INVALIDPLAYLIST("All EXT-X-MEDIA tags in the same Group MUST have different NAME attributes.", params.onError);
      }
      // 验证每组只能有一个 DEFAULT / Validate only one DEFAULT per group
      if (rendition.isDefault && group.some((r) => r.isDefault)) {
        utils.INVALIDPLAYLIST("A Group MUST NOT have more than one member with a DEFAULT attribute of YES.", params.onError);
      }
      group.push(rendition);
    }
  }
  return index;
}

function addCustomTag(playlist: MasterPlaylist | MediaPlaylist, name: string, value: unknown, attributes: TagAttributes | undefined) {
  if (!playlist.customTags) playlist.customTags = {};
  const key = name.replace(/-/g, "_");
  if (!playlist.customTags[key]) playlist.customTags[key] = [];
  // 优先使用 value / 可能是自定义解析器结果 / 回退到 attributes / Prefer value (which may be a custom parser result), fallback to attributes
  playlist.customTags[key].push(value && typeof value === "object" && !Array.isArray(value) ? value : attributes && Object.keys(attributes).length > 0 ? attributes : value);
}

/**
 * 解析主播放列表（包含 EXT-X-STREAM-INF、EXT-X-MEDIA 等标签）。
 *
 * Parses a Master Playlist (contains EXT-X-STREAM-INF, EXT-X-MEDIA, etc.).
 */
function parseMasterPlaylist(lines: Line[], params: ParseState): MasterPlaylist {
  const playlist: MasterPlaylist = {
    isMasterPlaylist: true,
    variants: [],
    sessionDataList: [],
    sessionKeyList: [],
  };

  // 预索引 EXT-X-MEDIA 标签为 Map<TYPE, Map<GROUP-ID, Rendition[]>>
  // 避免在 parseVariant 中进行 O(V×N) 扫描 / Pre-index EXT-X-MEDIA tags into Map<TYPE, Map<GROUP-ID, Rendition[]>>
  // This avoids O(V×N) scanning in parseVariant.
  const mediaGroups = buildMediaGroupIndex(lines, params);

  let variantIsScored = false;

  for (const [index, line] of lines.entries()) {
    if (typeof line === "string") continue;
    const { name, value, attributes, category } = line;

    if (name === T.EXT_X_VERSION) {
      playlist.version = value as number;
    } else if (name === T.EXT_X_CONTENT_STEERING) {
      playlist.contentSteering = {
        serverUri: attributes["SERVER-URI"],
        pathwayId: attributes["PATHWAY-ID"],
      };
    } else if (name === T.EXT_X_STREAM_INF) {
      const uriLine = lines[index + 1];
      if (typeof uriLine !== "string" || uriLine.startsWith("#")) {
        utils.INVALIDPLAYLIST("EXT-X-STREAM-INF must be followed by a URI line", params.onError);
      }
      const variant = parseVariant(attributes, uriLine as string, false, params, mediaGroups);
      if (typeof variant.score === "number") {
        variantIsScored = true;
        if (variant.score < 0) {
          utils.INVALIDPLAYLIST("SCORE attribute on EXT-X-STREAM-INF must be a positive decimal-floating-point number.", params.onError);
        }
      }
      playlist.variants.push(variant);
    } else if (name === T.EXT_X_I_FRAME_STREAM_INF) {
      const variant = parseVariant(attributes, attributes.URI, true, params, mediaGroups);
      playlist.variants.push(variant);
    } else if (name === T.EXT_X_SESSION_DATA) {
      const sessionData: SessionData = {
        id: attributes["DATA-ID"],
        value: attributes["VALUE"],
        uri: attributes["URI"],
        language: attributes["LANGUAGE"],
      };
      if (playlist.sessionDataList.some((item) => item.id === sessionData.id && item.language === sessionData.language)) {
        utils.INVALIDPLAYLIST("A Playlist MUST NOT contain more than one EXT-X-SESSION-DATA tag with the same DATA-ID attribute and the same LANGUAGE attribute.", params.onError);
      }
      playlist.sessionDataList.push(sessionData);
    } else if (name === T.EXT_X_SESSION_KEY) {
      if (attributes["METHOD"] === "NONE") {
        utils.INVALIDPLAYLIST("EXT-X-SESSION-KEY: The value of the METHOD attribute MUST NOT be NONE", params.onError);
      }
      const sessionKey: Key = {
        method: attributes["METHOD"],
        uri: attributes["URI"],
        iv: attributes["IV"],
        format: attributes["KEYFORMAT"],
        formatVersion: attributes["KEYFORMATVERSIONS"],
      };
      if (playlist.sessionKeyList.some((item) => sameKey(item, sessionKey))) {
        utils.INVALIDPLAYLIST(
          "A Master Playlist MUST NOT contain more than one EXT-X-SESSION-KEY tag with the same METHOD, URI, IV, KEYFORMAT, and KEYFORMATVERSIONS attribute values.",
          params.onError,
        );
      }
      setCompatibleVersionOfKey(params, attributes);
      playlist.sessionKeyList.push(sessionKey);
    } else if (name === T.EXT_X_INDEPENDENT_SEGMENTS) {
      if (playlist.independentSegments) {
        utils.INVALIDPLAYLIST("EXT-X-INDEPENDENT-SEGMENTS tag MUST NOT appear more than once in a Playlist", params.onError);
      }
      playlist.independentSegments = true;
    } else if (name === T.EXT_X_START) {
      if (playlist.start) {
        utils.INVALIDPLAYLIST("EXT-X-START tag MUST NOT appear more than once in a Playlist", params.onError);
      }
      if (typeof attributes["TIME-OFFSET"] !== "number") {
        utils.INVALIDPLAYLIST("EXT-X-START: TIME-OFFSET attribute is REQUIRED", params.onError);
      }
      playlist.start = {
        offset: attributes["TIME-OFFSET"],
        precise: attributes["PRECISE"] || false,
      };
    } else if (name === T.EXT_X_DEFINE) {
      if (!playlist.defines) playlist.defines = [];
      playlist.defines.push(attributes);
    } else if (category === "Unknown") {
      addCustomTag(playlist, name, value, attributes);
    }
  }

  // 验证分数一致性 / Validate scores
  if (variantIsScored) {
    for (const variant of playlist.variants) {
      if (typeof variant.score !== "number") {
        utils.INVALIDPLAYLIST("If any Variant Stream contains the SCORE attribute, then all Variant Streams in the Master Playlist SHOULD have a SCORE attribute", params.onError);
      }
    }
  }

  // 验证闭路字幕一致性 / Validate closed-captions consistency
  if (params.isClosedCaptionsNone) {
    for (const variant of playlist.variants) {
      const cc = variant.closedCaptions;
      if (cc && cc.length > 0) {
        utils.INVALIDPLAYLIST("If there is a variant with CLOSED-CAPTIONS attribute of NONE, all EXT-X-STREAM-INF tags MUST have this attribute with a value of NONE", params.onError);
      }
    }
  }

  return playlist;
}

// ---------------------------------------------------------------------------
// Media Playlist parsing — 媒体播放列表解析
// ---------------------------------------------------------------------------

/**
 * 将 EXT-X-DATERANGE 标签属性解析为 DateRange 对象。
 *
 * Parses an EXT-X-DATERANGE tag's attributes into a DateRange object.
 */
function parseDateRange(attributes: TagAttributes, params: ParseState): DateRange {
  const id = attributes["ID"];
  const start = attributes["START-DATE"];
  const end = attributes["END-DATE"];
  if (typeof id !== "string" || id.length === 0) {
    utils.INVALIDPLAYLIST("EXT-X-DATERANGE: ID attribute is REQUIRED", params.onError);
  }
  if (!(start instanceof Date) || Number.isNaN(start.getTime())) {
    utils.INVALIDPLAYLIST("EXT-X-DATERANGE: START-DATE attribute is REQUIRED and must be a valid date", params.onError);
  }
  if (end !== undefined && (!(end instanceof Date) || Number.isNaN(end.getTime()))) {
    utils.INVALIDPLAYLIST("EXT-X-DATERANGE: END-DATE must be a valid date", params.onError);
  }

  const attrs: TagAttributes = {};
  for (const key of Object.keys(attributes)) {
    if (key.startsWith("SCTE35-") || key.startsWith("X-")) {
      attrs[key] = attributes[key];
    }
  }
  return {
    id,
    classId: attributes["CLASS"],
    start,
    cue: attributes["CUE"],
    end,
    duration: attributes["DURATION"],
    plannedDuration: attributes["PLANNED-DURATION"],
    endOnNext: attributes["END-ON-NEXT"],
    attributes: attrs,
  };
}

/**
 * 从播放列表中指定行范围解析出一个媒体片段。
 *
 * Parses a Media Segment from a range of lines in the playlist.
 * Collects all the segment-level tags that apply to a URI.
 */
function parseSegment(lines: Line[], uri: string, start: number, end: number, mediaSequenceNumber: number, discontinuitySequence: number, params: ParseState): Segment {
  const segment: Segment = {
    uri,
    mediaSequenceNumber,
    discontinuitySequence,
    markers: [],
    parts: [],
  };

  let partHint = false;

  for (let i = start; i <= end; i++) {
    const { name, value, attributes } = lines[i] as Tag;

    if (name === T.EXTINF) {
      const extinf = value as { duration: number; title?: string };
      if (!Number.isInteger(extinf.duration) && params.compatibleVersion < 3) {
        params.compatibleVersion = 3;
      }
      if (params.targetDuration > 0 && Math.round(extinf.duration) > params.targetDuration) {
        utils.INVALIDPLAYLIST("EXTINF duration, when rounded to the nearest integer, MUST be less than or equal to the target duration", params.onError);
      }
      segment.duration = extinf.duration;
      segment.title = extinf.title;
    } else if (name === T.EXT_X_BYTERANGE) {
      if (params.compatibleVersion < 4) {
        params.compatibleVersion = 4;
      }
      segment.byterange = value as Byterange;
    } else if (name === T.EXT_X_DISCONTINUITY) {
      if (segment.parts && segment.parts.length > 0) {
        utils.INVALIDPLAYLIST("EXT-X-DISCONTINUITY must appear before the first EXT-X-PART tag of the Parent Segment.", params.onError);
      }
      segment.discontinuity = true;
    } else if (name === T.EXT_X_GAP) {
      if (params.compatibleVersion < 8) {
        params.compatibleVersion = 8;
      }
      segment.gap = true;
    } else if (name === T.EXT_X_KEY) {
      if (segment.parts && segment.parts.length > 0) {
        utils.INVALIDPLAYLIST("EXT-X-KEY must appear before the first EXT-X-PART tag of the Parent Segment.", params.onError);
      }
      setCompatibleVersionOfKey(params, attributes);
      segment.key = {
        method: attributes["METHOD"],
        uri: attributes["URI"],
        iv: attributes["IV"],
        format: attributes["KEYFORMAT"],
        formatVersion: attributes["KEYFORMATVERSIONS"],
      };
    } else if (name === T.EXT_X_MAP) {
      if (segment.parts && segment.parts.length > 0) {
        utils.INVALIDPLAYLIST("EXT-X-MAP must appear before the first EXT-X-PART tag of the Parent Segment.", params.onError);
      }
      if (params.compatibleVersion < 5) {
        params.compatibleVersion = 5;
      }
      params.hasMap = true;
      segment.map = {
        uri: attributes["URI"],
        byterange: attributes["BYTERANGE"],
      };
    } else if (name === T.EXT_X_PROGRAM_DATE_TIME) {
      segment.programDateTime = value as string;
    } else if (name === T.EXT_X_DEVICE_TIME) {
      segment.deviceTime = value as string;
    } else if (name === T.EXT_X_DATERANGE) {
      segment.dateRange = (lines[i] as Tag).dateRange!;
    } else if (name === T.EXT_X_CUE_OUT) {
      segment.markers!.push({
        type: "OUT",
        duration: (attributes && attributes.DURATION) || value,
      });
    } else if (name === T.EXT_X_CUE_IN) {
      segment.markers!.push({ type: "IN" });
    } else if (name === T.EXT_X_CUE_OUT_CONT || name === T.EXT_X_CUE || name === T.EXT_OATCLS_SCTE35 || name === T.EXT_X_ASSET || name === T.EXT_X_SCTE35) {
      segment.markers!.push({
        type: "RAW",
        tagName: name,
        value: value as string,
      });
    } else if (name === T.EXT_X_PRELOAD_HINT && !attributes["TYPE"]) {
      utils.INVALIDPLAYLIST("EXT-X-PRELOAD-HINT: TYPE attribute is mandatory", params.onError);
    } else if (name === T.EXT_X_PRELOAD_HINT && attributes["TYPE"] === "PART" && partHint) {
      utils.INVALIDPLAYLIST("Servers should not add more than one EXT-X-PRELOAD-HINT tag with the same TYPE attribute to a Playlist.", params.onError);
    } else if ((name === T.EXT_X_PART || name === T.EXT_X_PRELOAD_HINT) && !attributes["URI"]) {
      utils.INVALIDPLAYLIST("EXT-X-PART / EXT-X-PRELOAD-HINT: URI attribute is mandatory", params.onError);
    } else if (name === T.EXT_X_PRELOAD_HINT && attributes["TYPE"] === "MAP") {
      params.hasMap = true;
      segment.map = {
        hint: true,
        uri: attributes["URI"],
        byterange: {
          length: attributes["BYTERANGE-LENGTH"],
          offset: attributes["BYTERANGE-START"] || 0,
        },
      };
    } else if (name === T.EXT_X_PART || (name === T.EXT_X_PRELOAD_HINT && attributes["TYPE"] === "PART")) {
      if (name === T.EXT_X_PART && !attributes["DURATION"]) {
        utils.INVALIDPLAYLIST("EXT-X-PART: DURATION attribute is mandatory", params.onError);
      }
      if (name === T.EXT_X_PRELOAD_HINT) {
        partHint = true;
      }
      const partialSegment: PartialSegment = {
        hint: name === T.EXT_X_PRELOAD_HINT,
        uri: attributes["URI"],
        byterange:
          name === T.EXT_X_PART
            ? attributes["BYTERANGE"]
            : {
                length: attributes["BYTERANGE-LENGTH"],
                offset: attributes["BYTERANGE-START"] || 0,
              },
        duration: attributes["DURATION"],
        independent: attributes["INDEPENDENT"],
        gap: attributes["GAP"],
      };
      if (segment.gap && !partialSegment.gap) {
        utils.INVALIDPLAYLIST("Partial segments must have GAP=YES if they are in a gap (EXT-X-GAP)", params.onError);
      }
      segment.parts!.push(partialSegment);
    }
  }

  return segment;
}

/**
 * 解析 LL-HLS 的预取片段（EXT-X-PREFETCH）。
 *
 * Parses a Prefetch Segment (EXT-X-PREFETCH) for LL-HLS.
 */
function parsePrefetchSegment(lines: Line[], uri: string, start: number, end: number, mediaSequenceNumber: number, discontinuitySequence: number, params: ParseState): PrefetchSegment {
  const segment: PrefetchSegment = {
    uri,
    mediaSequenceNumber,
    discontinuitySequence,
  };

  for (let i = start; i <= end; i++) {
    const { name, attributes } = lines[i] as Tag;

    if (name === T.EXTINF) {
      utils.INVALIDPLAYLIST("A prefetch segment must not be advertised with an EXTINF tag.", params.onError);
    } else if (name === T.EXT_X_DISCONTINUITY) {
      utils.INVALIDPLAYLIST("A prefetch segment must not be advertised with an EXT-X-DISCONTINUITY tag.", params.onError);
    } else if (name === T.EXT_X_PREFETCH_DISCONTINUITY) {
      segment.discontinuity = true;
    } else if (name === T.EXT_X_KEY) {
      setCompatibleVersionOfKey(params, attributes);
      segment.key = {
        method: attributes["METHOD"],
        uri: attributes["URI"],
        iv: attributes["IV"],
        format: attributes["KEYFORMAT"],
        formatVersion: attributes["KEYFORMATVERSIONS"],
      };
    } else if (name === T.EXT_X_MAP) {
      utils.INVALIDPLAYLIST("Prefetch segments must not be advertised with an EXT-X-MAP tag.", params.onError);
    }
  }

  return segment;
}

/**
 * 将片段添加到播放列表，解析继承的属性。
 *
 * Adds a segment to the playlist, resolving inherited properties
 * (key, map, discontinuity sequence, byterange offset).
 */
function addSegment(
  playlist: MediaPlaylist,
  segment: Segment,
  discontinuitySequence: number,
  params: ParseState,
  currentKey?: Key | null,
  currentMap?: MediaInitializationSection | null,
): [number, Key | null, MediaInitializationSection | null] {
  const { discontinuity, key, map, byterange, uri } = segment;

  // 计算不连续序列号 / Calculate discontinuity sequence
  if (discontinuity) {
    segment.discontinuitySequence = discontinuitySequence + 1;
  }

  // 如果未指定则从前一片段继承 Key / Inherit key from previous segment if not specified
  if (!key) {
    segment.key = currentKey;
  }

  // 如果未指定则从前一片段继承 Map / Inherit map from previous segment if not specified
  if (!map) {
    segment.map = currentMap;
  }

  // 解析隐式 byte range 偏移量 / Resolve implicit byterange offset
  if (byterange && byterange.offset === -1) {
    const { segments } = playlist;
    if (segments.length > 0) {
      const prevSegment = segments[segments.length - 1];
      if (prevSegment.byterange && prevSegment.uri === uri) {
        byterange.offset = prevSegment.byterange.offset + prevSegment.byterange.length;
      } else {
        utils.INVALIDPLAYLIST("If offset of EXT-X-BYTERANGE is not present, a previous Media Segment MUST be a sub-range of the same media resource", params.onError);
      }
    } else {
      utils.INVALIDPLAYLIST("If offset of EXT-X-BYTERANGE is not present, a previous Media Segment MUST appear in the Playlist file", params.onError);
    }
  }

  playlist.segments.push(segment);

  return [segment.discontinuitySequence, segment.key ?? null, segment.map ?? null];
}

/**
 * 验证所有片段的 DateRange 约束。
 *
 * Validates DateRange constraints across the full playlist.
 */
function checkDateRange(dateRanges: DateRange[], segments: Segment[], params: ParseState) {
  const earliestDates = new Map<string, Date>();
  const rangeList = new Map<string, Array<{ start: number; end: number }>>();
  const hasProgramDateTime = segments.some((segment) => Boolean(segment.programDateTime));
  const hasDateRange = dateRanges.some((dateRange) => Boolean(dateRange.start));

  for (let i = dateRanges.length - 1; i >= 0; i--) {
    const dateRange = dateRanges[i];
    if (dateRange.start) {
      if (dateRange.endOnNext && !dateRange.classId) {
        utils.INVALIDPLAYLIST("An EXT-X-DATERANGE with END-ON-NEXT=YES must have a CLASS attribute.", params.onError);
      }

      // END-ON-NEXT 不能与 DURATION 或 END-DATE 共存 / END-ON-NEXT cannot coexist with DURATION or END-DATE
      if (dateRange.endOnNext && (dateRange.end || dateRange.duration)) {
        utils.INVALIDPLAYLIST("An EXT-X-DATERANGE tag with an END-ON-NEXT=YES attribute MUST NOT contain DURATION or END-DATE attributes.", params.onError);
      }

      const start = dateRange.start.getTime();
      const duration = dateRange.duration || 0;

      // END-DATE 必须等于 START-DATE + DURATION / END-DATE must equal START-DATE + DURATION
      if (dateRange.end && dateRange.duration) {
        if (start + duration * 1000 !== dateRange.end.getTime()) {
          utils.INVALIDPLAYLIST("END-DATE MUST be equal to the value of the START-DATE attribute plus the value of the DURATION", params.onError);
        }
      }

      // 解析 END-ON-NEXT / Resolve END-ON-NEXT
      if (dateRange.endOnNext && dateRange.classId) {
        dateRange.end = earliestDates.get(dateRange.classId);
      }

      earliestDates.set(dateRange.classId!, dateRange.start);

      const end = dateRange.end ? dateRange.end.getTime() : start + duration * 1000;

      // 检查相同 CLASS 的范围是否重叠 / Check overlapping ranges with same CLASS
      if (dateRange.classId) {
        const range = rangeList.get(dateRange.classId);
        if (range) {
          for (const entry of range) {
            if ((entry.start <= start && entry.end > start) || (entry.start >= start && entry.start < end)) {
              utils.INVALIDPLAYLIST("DATERANGE tags with the same CLASS should not overlap", params.onError);
            }
          }
          range.push({ start, end });
        } else {
          rangeList.set(dateRange.classId, [{ start, end }]);
        }
      }
    }
  }

  // 如果存在任何 DateRange，则必须至少有一个 PROGRAM-DATE-TIME / If any DateRange exists, there must be at least one PROGRAM-DATE-TIME
  if (hasDateRange && !hasProgramDateTime) {
    utils.INVALIDPLAYLIST("If a Playlist contains an EXT-X-DATERANGE tag, it MUST also contain at least one EXT-X-PROGRAM-DATE-TIME tag.", params.onError);
  }
}

/**
 * 验证 LL-HLS / 低延迟 HLS 的兼容性约束。
 *
 * Validates LL-HLS (Low-Latency HLS) compatibility constraints.
 */
function checkLowLatencyCompatibility(playlist: MediaPlaylist, containsParts: boolean, params: ParseState) {
  const { lowLatencyCompatibility, targetDuration, partTargetDuration } = playlist;
  const { canSkipUntil, holdBack, partHoldBack } = lowLatencyCompatibility!;

  // Skip 边界必须至少为目标时长的 6 倍 / Skip boundary must be at least 6x target duration
  // https://datatracker.ietf.org/doc/html/rfc8216#section-4.3.3.1
  if (canSkipUntil !== undefined && canSkipUntil < targetDuration! * 6) {
    utils.INVALIDPLAYLIST("The Skip Boundary must be at least six times the EXT-X-TARGETDURATION.", params.onError);
  }

  // HOLD-BACK 必须至少为目标时长的 3 倍 / HOLD-BACK must be at least 3x target duration
  if (holdBack !== undefined && holdBack < targetDuration! * 3) {
    utils.INVALIDPLAYLIST("HOLD-BACK must be at least three times the EXT-X-TARGETDURATION.", params.onError);
  }

  if (containsParts) {
    if (partTargetDuration === undefined) {
      utils.INVALIDPLAYLIST("EXT-X-PART-INF is required if a Playlist contains one or more EXT-X-PART tags", params.onError);
    }
    if (partHoldBack === undefined) {
      utils.INVALIDPLAYLIST("PART-HOLD-BACK attribute is mandatory", params.onError);
    }
    if (partHoldBack !== undefined && partTargetDuration !== undefined && partHoldBack < partTargetDuration) {
      utils.INVALIDPLAYLIST("PART-HOLD-BACK must be at least PART-TARGET", params.onError);
    }

    // 验证部分片段的时长 / Validate partial segment durations
    for (const [segmentIndex, { parts }] of playlist.segments.entries()) {
      if (!parts || parts.length === 0) continue;
      if (segmentIndex < playlist.segments.length - 3) {
        utils.INVALIDPLAYLIST("Remove EXT-X-PART tags from the Playlist after they are greater than three target durations from the end of the Playlist.", params.onError);
      }
      for (const [partIndex, { duration }] of parts.entries()) {
        if (duration === undefined) continue;
        if (duration > partTargetDuration!) {
          utils.INVALIDPLAYLIST("PART-TARGET is the maximum duration of any Partial Segment", params.onError);
        }
        if (partIndex < parts.length - 1 && duration < partTargetDuration! * 0.85) {
          utils.INVALIDPLAYLIST("All Partial Segments except the last part of a segment must have a duration of at least 85% of PART-TARGET", params.onError);
        }
      }
    }

    // 填充 rendition report 的默认值 / Fill in rendition report defaults
    for (const report of playlist.renditionReports) {
      const lastSegment = playlist.segments[playlist.segments.length - 1];
      if (report.lastMSN === undefined && lastSegment) {
        report.lastMSN = lastSegment.mediaSequenceNumber;
      }
      if ((report.lastPart === undefined || report.lastPart === null) && lastSegment && lastSegment.parts && lastSegment.parts.length > 0) {
        report.lastPart = lastSegment.parts.length - 1;
      }
    }
  }
}

/**
 * 解析媒体播放列表（包含片段和媒体级别标签）。
 *
 * Parses a Media Playlist (contains segments and media-level tags).
 */
function parseMediaPlaylist(lines: Line[], params: ParseState): MediaPlaylist {
  const playlist: MediaPlaylist = {
    isMasterPlaylist: false,
    segments: [],
    prefetchSegments: [],
    renditionReports: [],
    dateRanges: [],
  };

  let segmentStart = -1;
  let mediaSequence = 0;
  let discontinuitySequence = 0;
  let currentKey: Key | null = null;
  let currentMap: MediaInitializationSection | null = null;
  let containsParts = false;
  let prefetchFound = false;

  for (const [index, line] of lines.entries()) {
    if (typeof line === "string") {
      // URI 行 — 完成当前片段 / URI line - finalize the current segment
      if (segmentStart === -1) {
        utils.INVALIDPLAYLIST("A URI line is not preceded by any segment tags", params.onError);
        continue;
      }
      if (prefetchFound) {
        utils.INVALIDPLAYLIST("These segments must appear after all complete segments.", params.onError);
      }

      const segment = parseSegment(lines, line, segmentStart, index - 1, mediaSequence++, discontinuitySequence, params);

      const [newDiscSeq, newKey, newMap] = addSegment(playlist, segment, discontinuitySequence, params, currentKey, currentMap);
      discontinuitySequence = newDiscSeq;
      currentKey = newKey;
      currentMap = newMap;

      if (!containsParts && segment.parts && segment.parts.length > 0) {
        containsParts = true;
      }

      segmentStart = -1;
      continue;
    }

    // 标签行 / Tag line
    const { name, value, attributes, category } = line as Tag;

    // 在播放列表级别处理 EXT-X-DATERANGE / 在分类分段之前 / Handle EXT-X-DATERANGE at playlist level (before category segmentation)
    if (name === T.EXT_X_DATERANGE) {
      const dateRange = parseDateRange(attributes, params);
      line.dateRange = dateRange;
      playlist.dateRanges.push(dateRange);
    }

    if (category === "Segment") {
      if (segmentStart === -1) {
        segmentStart = index;
      }
      continue;
    }

    if (name === T.EXT_X_VERSION) {
      if (playlist.version === undefined) {
        playlist.version = value as number;
      } else {
        utils.INVALIDPLAYLIST("A Playlist file MUST NOT contain more than one EXT-X-VERSION tag.", params.onError);
      }
    } else if (name === T.EXT_X_TARGETDURATION) {
      if (!Number.isInteger(value) || (value as number) <= 0) {
        utils.INVALIDPLAYLIST("EXT-X-TARGETDURATION must be a positive integer.", params.onError);
      }
      playlist.targetDuration = params.targetDuration = value as number;
    } else if (name === T.EXT_X_ALLOW_CACHE) {
      playlist.allowCache = value === "YES";
    } else if (name === T.EXT_X_MEDIA_SEQUENCE) {
      if (playlist.segments.length > 0) {
        utils.INVALIDPLAYLIST("The EXT-X-MEDIA-SEQUENCE tag MUST appear before the first Media Segment in the Playlist.", params.onError);
      }
      playlist.mediaSequenceBase = value as number;
      mediaSequence = value as number;
    } else if (name === T.EXT_X_BITRATE) {
      // RFC 8216bis：媒体播放列表的片段比特率 / RFC 8216bis: segment bitrate of the media playlist
      playlist.bitrate = value as number;
    } else if (name === T.EXT_X_DISCONTINUITY_SEQUENCE) {
      if (playlist.segments.length > 0) {
        utils.INVALIDPLAYLIST("The EXT-X-DISCONTINUITY-SEQUENCE tag MUST appear before the first Media Segment in the Playlist.", params.onError);
      }
      if (segmentStart !== -1) {
        utils.INVALIDPLAYLIST("The EXT-X-DISCONTINUITY-SEQUENCE tag MUST appear before any EXT-X-DISCONTINUITY tag.", params.onError);
      }
      playlist.discontinuitySequenceBase = value as number;
      discontinuitySequence = value as number;
    } else if (name === T.EXT_X_ENDLIST) {
      playlist.endlist = true;
    } else if (name === T.EXT_X_PLAYLIST_TYPE) {
      playlist.playlistType = value as string;
    } else if (name === T.EXT_X_I_FRAMES_ONLY) {
      if (params.compatibleVersion < 4) {
        params.compatibleVersion = 4;
      }
      playlist.isIFrame = true;
    } else if (name === T.EXT_X_INDEPENDENT_SEGMENTS) {
      if (playlist.independentSegments) {
        utils.INVALIDPLAYLIST("EXT-X-INDEPENDENT-SEGMENTS tag MUST NOT appear more than once in a Playlist", params.onError);
      }
      playlist.independentSegments = true;
    } else if (name === T.EXT_X_START) {
      if (playlist.start) {
        utils.INVALIDPLAYLIST("EXT-X-START tag MUST NOT appear more than once in a Playlist", params.onError);
      }
      if (typeof attributes["TIME-OFFSET"] !== "number") {
        utils.INVALIDPLAYLIST("EXT-X-START: TIME-OFFSET attribute is REQUIRED", params.onError);
      }
      playlist.start = {
        offset: attributes["TIME-OFFSET"],
        precise: attributes["PRECISE"] || false,
      };
    } else if (name === T.EXT_X_SERVER_CONTROL) {
      if (!attributes["CAN-BLOCK-RELOAD"]) {
        utils.INVALIDPLAYLIST("EXT-X-SERVER-CONTROL: CAN-BLOCK-RELOAD=YES is mandatory for Low-Latency HLS", params.onError);
      }
      playlist.lowLatencyCompatibility = {
        canBlockReload: attributes["CAN-BLOCK-RELOAD"],
        canSkipUntil: attributes["CAN-SKIP-UNTIL"],
        holdBack: attributes["HOLD-BACK"],
        partHoldBack: attributes["PART-HOLD-BACK"],
      };
    } else if (name === T.EXT_X_PART_INF) {
      if (!attributes["PART-TARGET"]) {
        utils.INVALIDPLAYLIST("EXT-X-PART-INF: PART-TARGET attribute is mandatory", params.onError);
      }
      playlist.partTargetDuration = attributes["PART-TARGET"];
    } else if (name === T.EXT_X_RENDITION_REPORT) {
      if (!attributes["URI"]) {
        utils.INVALIDPLAYLIST("EXT-X-RENDITION-REPORT: URI attribute is mandatory", params.onError);
      }
      if (/^[a-z]+:/i.test(attributes["URI"])) {
        utils.INVALIDPLAYLIST("EXT-X-RENDITION-REPORT: URI must be relative to the playlist uri", params.onError);
      }
      playlist.renditionReports.push({
        uri: attributes["URI"],
        lastMSN: attributes["LAST-MSN"],
        lastPart: attributes["LAST-PART"],
      });
    } else if (name === T.EXT_X_SKIP) {
      if (!attributes["SKIPPED-SEGMENTS"]) {
        utils.INVALIDPLAYLIST("EXT-X-SKIP: SKIPPED-SEGMENTS attribute is mandatory", params.onError);
      }
      if (params.compatibleVersion < 9) {
        params.compatibleVersion = 9;
      }
      playlist.skip = attributes["SKIPPED-SEGMENTS"];
      mediaSequence += playlist.skip!;
    } else if (name === T.EXT_X_PREFETCH) {
      const segment = parsePrefetchSegment(lines, value as string, segmentStart === -1 ? index : segmentStart, index - 1, mediaSequence++, discontinuitySequence, params);
      if (segment.discontinuity) {
        segment.discontinuitySequence++;
        discontinuitySequence = segment.discontinuitySequence;
      }
      if (!segment.key) {
        segment.key = currentKey;
      }
      playlist.prefetchSegments.push(segment);
      prefetchFound = true;
      segmentStart = -1;
    } else if (name === T.EXT_X_DEFINE) {
      if (!playlist.defines) playlist.defines = [];
      playlist.defines.push(attributes);
    } else if (category === "Unknown") {
      addCustomTag(playlist, name, value, attributes);
    }
  }

  if (playlist.targetDuration === undefined) {
    utils.INVALIDPLAYLIST("The EXT-X-TARGETDURATION tag is REQUIRED", params.onError);
  }

  // 处理尾部片段 / 末尾没有 URI 行 / Handle trailing segments (no URI line at end)
  if (segmentStart !== -1) {
    const segment = parseSegment(lines, "", segmentStart, lines.length - 1, mediaSequence++, discontinuitySequence, params);
    const { parts } = segment;
    if (parts && parts.length > 0 && !playlist.endlist && !parts[parts.length - 1]?.hint) {
      utils.INVALIDPLAYLIST(
        "If the Playlist contains EXT-X-PART tags and does not contain an EXT-X-ENDLIST tag, the Playlist must contain an EXT-X-PRELOAD-HINT tag with a TYPE=PART attribute",
        params.onError,
      );
    }
    addSegment(playlist, segment, discontinuitySequence, params, currentKey, currentMap);
    if (!containsParts && segment.parts && segment.parts.length > 0) {
      containsParts = true;
    }
  }

  // 验证 DateRange 约束 / Validate DateRanges
  checkDateRange(playlist.dateRanges, playlist.segments, params);

  // 验证 LL-HLS 兼容性 / Validate LL-HLS compatibility
  if (playlist.lowLatencyCompatibility) {
    checkLowLatencyCompatibility(playlist, containsParts, params);
  }

  return playlist;
}

// ---------------------------------------------------------------------------
// Semantic analysis (structured parsing) — 语义分析（结构化解析）
// ---------------------------------------------------------------------------

/**
 * 对解析后的行执行语义分析，生成结构化的 MasterPlaylist 或 MediaPlaylist。
 *
 * Performs semantic analysis on the parsed lines to produce
 * a structured MasterPlaylist or MediaPlaylist.
 */
function semanticParser(lines: Line[], params: ParseState): MasterPlaylist | MediaPlaylist {
  let playlist: MasterPlaylist | MediaPlaylist;

  if (params.isMasterPlaylist) {
    playlist = parseMasterPlaylist(lines, params);
  } else {
    playlist = parseMediaPlaylist(lines, params);
    if (!playlist.isMasterPlaylist && !playlist.isIFrame && params.hasMap && params.compatibleVersion < 6) {
      params.compatibleVersion = 6;
    }
  }

  // 验证协议版本兼容性 / Validate protocol version compatibility
  // 仅当存在显式 EXT-X-VERSION 标签且版本过低时报告诊断 / Report when an explicit version tag is too low.
  // 如果没有版本标签，为互操作性接受播放列表 / If no version tag is specified, we accept the playlist for interoperability.
  if (params.compatibleVersion > 1) {
    if (playlist.version !== undefined && playlist.version !== null && playlist.version < params.compatibleVersion) {
      utils.INVALIDPLAYLIST(`EXT-X-VERSION needs to be ${params.compatibleVersion} or higher.`, params.onError);
    }
  }

  return playlist;
}

// ---------------------------------------------------------------------------
// URI resolution — URI 解析
// ---------------------------------------------------------------------------

/**
 * 将播放列表中所有相对 URI 相对于基准 URI 进行解析。
 *
 * Resolves all relative URIs in a playlist against a base URI.
 * This supports both Master Playlists and Media Playlists.
 */
function resolvePlaylistUris(playlist: MasterPlaylist | MediaPlaylist, baseUri: string): void {
  if (playlist.isMasterPlaylist) {
    const master = playlist as MasterPlaylist;

    // 解析 Variant URI / Resolve variant URIs
    for (const variant of master.variants) {
      variant.uri = utils.resolveUrl(baseUri, variant.uri);

      // 解析每个 Variant 内部的 Rendition URI / audio / video / subtitles / Resolve rendition URIs inside each variant (audio / video / subtitles)
      for (const type of ["audio", "video", "subtitles", "closedCaptions"] as const) {
        const renditions = variant[type];
        if (renditions) {
          for (const r of renditions) {
            if (r.uri) {
              r.uri = utils.resolveUrl(baseUri, r.uri);
            }
          }
        }
      }
    }

    // 解析 Session Data URI / Resolve session data URIs
    for (const sd of master.sessionDataList) {
      if (sd.uri) {
        sd.uri = utils.resolveUrl(baseUri, sd.uri);
      }
    }

    // 解析 Session Key URI / Resolve session key URIs
    for (const sk of master.sessionKeyList) {
      if (sk.uri) {
        sk.uri = utils.resolveUrl(baseUri, sk.uri);
      }
    }

    // 解析 Content Steering URI / Resolve content steering URI
    const steering = master.contentSteering;
    if (steering) {
      steering.serverUri = utils.resolveUrl(baseUri, steering.serverUri);
    }
  } else {
    const mp = playlist as MediaPlaylist;
    // 解析 Segment URI / Resolve segment URIs
    for (const segment of mp.segments) {
      segment.uri = utils.resolveUrl(baseUri, segment.uri);
      if (segment.key && segment.key.uri) {
        segment.key.uri = utils.resolveUrl(baseUri, segment.key.uri);
      }
      if (segment.map && segment.map.uri) {
        segment.map.uri = utils.resolveUrl(baseUri, segment.map.uri);
      }
      if (segment.parts) {
        for (const part of segment.parts) {
          part.uri = utils.resolveUrl(baseUri, part.uri);
        }
      }
    }
    // 解析 Prefetch Segment URI / Resolve prefetch segment URIs
    for (const prefetch of mp.prefetchSegments) {
      prefetch.uri = utils.resolveUrl(baseUri, prefetch.uri);
      if (prefetch.key && prefetch.key.uri) {
        prefetch.key.uri = utils.resolveUrl(baseUri, prefetch.key.uri);
      }
    }
    // 解析 Rendition Report URI / Resolve rendition report URIs
    for (const report of mp.renditionReports) {
      report.uri = utils.resolveUrl(baseUri, report.uri);
    }
  }
}

// ---------------------------------------------------------------------------
// Main parse function — 主解析函数
// ---------------------------------------------------------------------------

/**
 * 将 M3U8 播放列表字符串解析为结构化对象。
 *
 * Parses an M3U8 playlist string into a structured object.
 *
 * Automatically detects whether the playlist is a Master Playlist or
 * Media Playlist and parses accordingly.
 *
 * @param text - The raw M3U8 playlist content as a string
 * @param options - Optional parsing options
 * @param options.uri - Base URI for resolving relative URLs in the playlist
 * @param options.onError - Callback for invalid playlist diagnostics
 * @returns A structured MasterPlaylist or MediaPlaylist object
 * @remarks Invalid input is reported through `onError` and `console.warn`;
 * parsing continues and returns the available partial playlist.
 *
 * @example
 * ```typescript
 * import { parser } from '@skax/hls-parse';
 *
 * // Parse a simple media playlist
 * const media = parser(`#EXTM3U
 * #EXT-X-TARGETDURATION:10
 * #EXTINF:9.009,
 * segment1.ts
 * #EXTINF:9.009,
 * segment2.ts
 * #EXT-X-ENDLIST`);
 *
 * // Parse with relative URL resolution
 * const master = parser(m3u8Content, {
 *   uri: 'https://example.com/path/to/playlist.m3u8'
 * });
 * ```
 */
function parser(text: string, options?: ParserOptions): MasterPlaylist | MediaPlaylist {
  const params: ParseState = {
    isMasterPlaylist: undefined,
    hasMap: false,
    targetDuration: 0,
    compatibleVersion: 1,
    isClosedCaptionsNone: false,
    hash: {},
    customParsers: options?.customTagParsers,
    onError: options?.onError,
  };

  const lines = lexicalParser(text, params);
  const playlist = semanticParser(lines, params);
  playlist.source = text;

  // 如果提供了基准 URI 则解析相对 URI / Resolve relative URIs if a base URI is provided
  if (options?.uri) {
    resolvePlaylistUris(playlist, options.uri);
  }

  return playlist;
}

export default parser;
export { parser };
