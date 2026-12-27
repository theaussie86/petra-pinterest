import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  baseMimeType,
  createPinImageUploadUrl,
  detectImageType,
  downloadPinImageBytes,
  findPinByImageHash,
  getPin,
  getPinImageInfo,
  imageBytesMatchType,
  imageExtensionFor,
  insertAgentPin,
  isPinImagePathUsed,
  isSupportedImageType,
  PinImagePathConflictError,
  removePinImage,
  updateAgentPin,
  uploadPinImageBytes,
  type AgentPinUpdate,
  type PinProvenance,
} from '@/lib/api/pins'
import type { Pin } from '@/types/pins'
import type { FetchedImage, McpUserContext } from '../context'
import { defineTool, errorResult, jsonResult, type ToolResult } from '../tool'
import { MAX_BASE64_HINT, MAX_BULK_IMAGES, MAX_IMAGE_BYTES, SUPPORTED_IMAGE_LIST } from '../image-limits'
import { pinToResult } from './pins'

/**
 * Appended to the pin write tools' descriptions while the account switched AI
 * metadata generation off (ADR-0009).
 */
export const AI_METADATA_OFF_NOTE =
  'KI-Metadaten sind für dieses Konto ausgeschaltet: Titel, Beschreibung und Alt-Text schreibst du selbst, eine automatische Generierung gibt es nicht.'



/**
 * The three fields a pin needs to be schedulable (ADR-0006, Spec #115 user
 * stories 33/34). Complete metadata promotes a pin to `metadata_created`; a gap
 * is reported back as a list of the missing fields (German labels for the user).
 */
const METADATA_LABELS = {
  title: 'Titel',
  description: 'Beschreibung',
  board: 'Board',
} as const

/** Trim a free-text field to null when empty/whitespace, else the trimmed text. */
function cleanText(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** The names of the metadata fields still missing for `metadata_created`. */
function missingMetadata(fields: {
  title: string | null
  description: string | null
  board: string | null
}): string[] {
  const missing: string[] = []
  if (!fields.title) missing.push(METADATA_LABELS.title)
  if (!fields.description) missing.push(METADATA_LABELS.description)
  if (!fields.board) missing.push(METADATA_LABELS.board)
  return missing
}

/** Shared metadata fields for `create_pin`, `set_pin_metadata` and `update_pin`. */
const metadataShape = {
  title: z.string().optional().describe('Pin-Titel.'),
  description: z.string().optional().describe('Pin-Beschreibung.'),
  board_id: z
    .string()
    .optional()
    .describe('Pinterest-Board-ID (aus list_boards: pinterest_board_id).'),
  board_name: z
    .string()
    .optional()
    .describe('Name des Boards (aus list_boards: name). Zusammen mit board_id angeben.'),
  alt_text: z.string().optional().describe('Alternativtext für Barrierefreiheit.'),
  link: z.string().optional().describe('Ziel-URL des Pins (alternate_url).'),
  ai_modified: z
    .boolean()
    .optional()
    .describe('KI-Kennzeichnung: Bild mit KI erzeugt/bearbeitet.'),
  synthetic_performer: z
    .boolean()
    .optional()
    .describe('KI-Kennzeichnung: rein KI-erfundene, fiktive Person. Impliziert ai_modified.'),
}

type MetadataInput = z.infer<z.ZodObject<typeof metadataShape>>

/**
 * Translate the agent-facing metadata fields into a pin update patch, keeping
 * only the fields the caller actually sent (so unset fields are never clobbered
 * to null). `synthetic_performer` always implies `ai_modified` (mirrors the UI).
 */
function metadataPatch(input: MetadataInput): Omit<AgentPinUpdate, 'source' | 'oauth_client_id'> {
  const patch: Omit<AgentPinUpdate, 'source' | 'oauth_client_id'> = {}
  if (input.title !== undefined) patch.title = cleanText(input.title)
  if (input.description !== undefined) patch.description = cleanText(input.description)
  if (input.alt_text !== undefined) patch.alt_text = cleanText(input.alt_text)
  if (input.link !== undefined) patch.alternate_url = cleanText(input.link)
  if (input.board_id !== undefined) {
    patch.pinterest_board_id = cleanText(input.board_id)
    patch.pinterest_board_name = cleanText(input.board_name)
  }
  if (input.synthetic_performer !== undefined) {
    patch.synthetic_performer = input.synthetic_performer
    if (input.synthetic_performer) patch.ai_modified = true
  }
  if (input.ai_modified !== undefined && patch.ai_modified === undefined) {
    patch.ai_modified = input.ai_modified
  }
  return patch
}

/** Provenance stamp for every MCP write (source + the token's client id). */
export function provenance(ctx: McpUserContext): PinProvenance {
  return { source: 'mcp', oauth_client_id: ctx.oauthClientId }
}

/**
 * A file reference as ChatGPT passes it for a field listed in
 * `_meta["openai/fileParams"]` (Apps SDK reference, "Define file inputs"):
 * `download_url` and `file_id` always, `mime_type`/`file_name` optional but
 * declared. Strict and string-only, the shape OpenAI documents.
 */
export const imageFileSchema = z
  .strictObject({
    download_url: z.string().describe('Vom Client gesetzte temporäre Download-URL. Nie selbst setzen.'),
    file_id: z.string().describe('Vom Client gesetzte Datei-ID. Nie selbst setzen.'),
    mime_type: z.string().optional().describe('MIME-Typ, falls vom Client geliefert.'),
    file_name: z.string().optional().describe('Dateiname, falls vom Client geliefert.'),
  })
  .describe(
    'Bild aus diesem Chat (hochgeladen oder erzeugt). Der Client (ChatGPT) füllt dieses Feld selbst. Felder nie selbst befüllen, keine URL, keinen Pfad und keine ID erfinden.',
  )

type ImageFileInput = z.infer<typeof imageFileSchema>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `imageFileSchema` that never fails validation. The SDK validates arguments
 * before the handler runs, and its generic "expected object, received string"
 * leaves the model no way forward when a host sends e.g. `"chat_upload"`
 * instead of a file object. So a malformed value is caught: an object that
 * still carries a string `download_url` is salvaged (extra keys dropped),
 * anything else becomes an empty file the handler answers with a helpful error.
 *
 * The published JSON Schema stays the strict file object, still required: zod
 * renders a catch as its inner schema plus `default: catchValue(undefined)`, and
 * returning `undefined` for that probe call keeps the `default` out (pinned by
 * a test, since this leans on zod's converter).
 */
const lenientImageFileSchema = imageFileSchema.catch((ctx): ImageFileInput =>
  ctx ? salvageImageFile(ctx.input) : (undefined as unknown as ImageFileInput),
)

/** The usable part of a malformed file value; an empty file when there is none. */
function salvageImageFile(value: unknown): ImageFileInput {
  if (isRecord(value) && typeof value.download_url === 'string') {
    return {
      download_url: value.download_url,
      file_id: typeof value.file_id === 'string' ? value.file_id : '',
      ...(typeof value.mime_type === 'string' ? { mime_type: value.mime_type } : {}),
      ...(typeof value.file_name === 'string' ? { file_name: value.file_name } : {}),
    }
  }
  return { download_url: '', file_id: '' }
}

/** Supabase signed upload URLs are valid for two hours (storage-js docs). */
const SIGNED_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000

/**
 * `request_pin_upload` — step one of the two-step upload (issue #135). Reserves
 * a fresh path `{tenant_id}/{uuid}.{ext}` in the pin-images bucket and returns a
 * signed upload URL, so an agent with a local or generated image (no public
 * URL) can PUT the bytes itself. Step two is `create_pin` with `upload_path`.
 */
export const requestPinUploadTool = defineTool({
  name: 'request_pin_upload',
  description:
    `Nur für Agenten mit Shell und Netzzugang (z. B. Cowork), die eine lokale Datei per HTTP PUT senden können. Nicht für Bilder aus einem ChatGPT-Chat, dort create_pin_from_chat_image aufrufen. Schritt 1 von 2: Liefert eine signierte Upload-URL (ca. 2 Stunden gültig) und einen upload_path. Lade das Bild per HTTP PUT mit passendem Content-Type hoch (Beispiel: curl_example) und rufe danach create_pin mit upload_path statt image_url auf. Erlaubt: ${SUPPORTED_IMAGE_LIST}.`,
  inputSchema: {
    content_type: z
      .string()
      .describe('MIME-Typ des Bilds, z. B. image/png. Muss beim PUT als Content-Type mitgeschickt werden.'),
  },
  handler: async ({ input, ctx }) => {
    const contentType = baseMimeType(input.content_type)
    if (!isSupportedImageType(contentType)) {
      return errorResult(
        `content_type ${input.content_type} wird nicht unterstützt. Erlaubt: ${SUPPORTED_IMAGE_LIST}.`,
      )
    }

    const slot = await createPinImageUploadUrl(contentType, ctx.tenantId, ctx.supabase)
    const file = `pin.${imageExtensionFor(contentType)}`
    return jsonResult({
      upload_url: slot.signedUrl,
      upload_path: slot.path,
      expires_at: new Date(Date.now() + SIGNED_UPLOAD_TTL_MS).toISOString(),
      curl_example: `curl -X PUT -H "Content-Type: ${contentType}" --data-binary @${file} "${slot.signedUrl}"`,
      next_step: 'Nach dem Upload create_pin mit upload_path aufrufen.',
    })
  },
})

/** An image in the tenant folder: its storage path and the hash of its content. */
interface StoredImage {
  path: string
  sha256: string
}

/** Validated image bytes that are not stored yet. */
interface LoadedImage {
  bytes: Uint8Array
  contentType: string
  sha256: string
}

/** Hex SHA-256 of the file content, the identity used to detect duplicates (ADR-0011). */
function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Upload validated image bytes to the tenant folder. */
async function storeLoadedImage(image: LoadedImage, ctx: McpUserContext): Promise<StoredImage> {
  const path = await uploadPinImageBytes(image.bytes, image.contentType, ctx.tenantId, ctx.supabase)
  return { path, sha256: image.sha256 }
}

/** Fetch `image_url` and store it in the tenant folder; returns path and content hash. */
async function storeImageFromUrl(
  imageUrl: string,
  ctx: McpUserContext,
): Promise<StoredImage | ToolResult> {
  const url = imageUrl.trim()
  if (!/^https:\/\//i.test(url)) {
    return errorResult('image_url muss eine HTTPS-URL sein.')
  }
  if (!ctx.fetchRemoteImage) {
    return errorResult('Bild-Download ist in dieser Umgebung nicht verfügbar.')
  }

  let image: FetchedImage
  try {
    image = await ctx.fetchRemoteImage(url)
  } catch {
    return errorResult('Das Bild konnte unter image_url nicht geladen werden.')
  }

  const contentType = baseMimeType(image.contentType ?? '')
  if (!contentType.startsWith('image/')) {
    return errorResult(
      `image_url liefert keinen Bildinhalt (Content-Type: ${image.contentType ?? 'unbekannt'}).`,
    )
  }
  if (image.bytes.byteLength > MAX_IMAGE_BYTES) {
    return errorResult('Das Bild ist größer als 20 MB.')
  }
  if (!imageBytesMatchType(new Uint8Array(image.bytes), contentType)) {
    return errorResult(
      `Der Bildinhalt unter image_url passt nicht zum Content-Type (${image.contentType ?? 'unbekannt'}). Erlaubt: ${SUPPORTED_IMAGE_LIST}.`,
    )
  }

  const bytes = new Uint8Array(image.bytes)
  return storeLoadedImage({ bytes, contentType, sha256: sha256Hex(bytes) }, ctx)
}

/**
 * Size-check and sniff raw image bytes whose type comes from the content alone
 * (no trustworthy declared type). `field` names the input in errors.
 */
function sniffImage(bytes: Uint8Array, field: string): LoadedImage | ToolResult {
  if (bytes.byteLength === 0) {
    return errorResult(`${field} ist leer.`)
  }
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return errorResult('Das Bild ist größer als 20 MB.')
  }
  const contentType = detectImageType(bytes)
  if (!contentType) {
    return errorResult(`${field} enthält kein unterstütztes Bild. Erlaubt: ${SUPPORTED_IMAGE_LIST}.`)
  }
  return { bytes, contentType, sha256: sha256Hex(bytes) }
}

/**
 * Fallbacks named whenever a chat file does not reach Pinfinity, so the model
 * has a way forward instead of retrying blindly.
 */
const CHAT_FILE_FALLBACKS =
  'Alternativen: Liegt das Bild unter einer öffentlichen HTTPS-URL, create_pin mit image_url aufrufen. Agenten mit Shell und Netz: request_pin_upload, Bild per PUT hochladen, dann create_pin mit upload_path. Sonst die Nutzerin bitten, das Bild erneut in den Chat zu laden, oder den Pin in der Pinfinity-Oberfläche anlegen. Leitfaden: get_image_upload_guide.'

/**
 * Load a file ChatGPT passed via `openai/fileParams`: it hands over a short-lived
 * `download_url`, which the server fetches. The served content type is often
 * generic, so the type is sniffed from the bytes. An empty `download_url` means
 * the client sent no file object (see `lenientImageFileSchema`). `field` names
 * the input in errors.
 */
async function loadChatImage(
  file: ImageFileInput,
  field: string,
  ctx: McpUserContext,
): Promise<LoadedImage | ToolResult> {
  const url = file.download_url.trim()
  if (!url) {
    return errorResult(
      `Der Client hat die Datei nicht übergeben: ${field} muss ein Datei-Objekt mit download_url und file_id sein, das ChatGPT selbst füllt (kam z. B. nur ein Text wie "chat_upload" oder gar nichts an, unterstützt dieser Client die Dateiübergabe hier nicht). Keine URL oder ID selbst eintragen. ${CHAT_FILE_FALLBACKS}`,
    )
  }
  if (!/^https:\/\//i.test(url)) {
    return errorResult(
      `${field}.download_url ist keine HTTPS-URL. Das Feld füllt der Client, nicht das Modell. ${CHAT_FILE_FALLBACKS}`,
    )
  }
  if (!ctx.fetchRemoteImage) {
    return errorResult('Bild-Download ist in dieser Umgebung nicht verfügbar.')
  }

  // Logs the origin only: the rest of the URL carries the signature.
  const origin = URL.canParse(url) ? new URL(url).origin : 'invalid-url'
  let image: FetchedImage
  try {
    image = await ctx.fetchRemoteImage(url)
  } catch (err) {
    console.warn('[mcp] image_file download failed', {
      origin,
      error: err instanceof Error ? err.message : 'unknown',
    })
    return errorResult(
      `Die Datei aus ${field} konnte nicht geladen werden (Download-Link evtl. abgelaufen). Einmal erneut aufrufen, damit der Client einen frischen Link setzt. ${CHAT_FILE_FALLBACKS}`,
    )
  }
  console.info('[mcp] image_file downloaded', {
    origin,
    bytes: image.bytes.byteLength,
    contentType: image.contentType,
  })
  return sniffImage(new Uint8Array(image.bytes), field)
}

/** Base64 alphabet (standard or URL-safe), optional padding, after whitespace is stripped. */
const BASE64_PATTERN = /^[A-Za-z0-9+/_-]+={0,2}$/

/** Decode inline `image_base64` (plain or as `data:` URL) and store it. */
async function storeImageFromBase64(
  data: string,
  ctx: McpUserContext,
): Promise<StoredImage | ToolResult> {
  const payload = data.trim().replace(/^data:[^,]*;base64,/i, '').replace(/\s+/g, '')
  if (!BASE64_PATTERN.test(payload)) {
    return errorResult('image_base64 ist kein gültiges Base64.')
  }
  const image = sniffImage(new Uint8Array(Buffer.from(payload, 'base64')), 'image_base64')
  return 'sha256' in image ? storeLoadedImage(image, ctx) : image
}

/**
 * Validate an object uploaded via `request_pin_upload`: it must sit directly in
 * the caller's tenant folder, not already back a pin, exist, and be a supported
 * image up to 20 MB. An invalid object (wrong type, too big) is deleted — the
 * "already used" check runs first so an existing pin's media is never touched.
 */
async function claimUploadedImage(
  uploadPath: string,
  ctx: McpUserContext,
): Promise<StoredImage | ToolResult> {
  const path = uploadPath.trim()
  const prefix = `${ctx.tenantId}/`
  const name = path.startsWith(prefix) ? path.slice(prefix.length) : ''
  if (!name || name.includes('/') || name.includes('..')) {
    return errorResult(
      'upload_path gehört nicht zu deinem Konto. Verwende den upload_path aus request_pin_upload.',
    )
  }

  if (await isPinImagePathUsed(path, ctx.supabase)) {
    return errorResult(
      'upload_path wird bereits von einem Pin verwendet. Für einen weiteren Pin request_pin_upload erneut aufrufen.',
    )
  }

  const info = await getPinImageInfo(path, ctx.supabase)
  if (!info) {
    return errorResult('Bild unter upload_path nicht gefunden - wurde der Upload ausgeführt?')
  }

  if (!isSupportedImageType(info.contentType ?? '')) {
    await removePinImage(path, ctx.supabase)
    return errorResult(
      `Die Datei unter upload_path ist kein unterstütztes Bild (Content-Type: ${info.contentType ?? 'unbekannt'}) und wurde gelöscht. Erlaubt: ${SUPPORTED_IMAGE_LIST}.`,
    )
  }
  if (info.size == null || info.size > MAX_IMAGE_BYTES) {
    await removePinImage(path, ctx.supabase)
    return errorResult(
      info.size == null
        ? 'Die Größe des Bilds unter upload_path ist unbekannt; es wurde gelöscht. Bitte erneut hochladen.'
        : 'Das Bild unter upload_path ist größer als 20 MB und wurde gelöscht.',
    )
  }

  // Trust the content, not the declared type: sniff the magic bytes and reject a
  // falsely declared object (e.g. HTML PUT as image/png) before it backs a pin.
  const bytes = await downloadPinImageBytes(path, ctx.supabase)
  if (!bytes || !imageBytesMatchType(bytes, info.contentType ?? '')) {
    await removePinImage(path, ctx.supabase)
    return errorResult(
      `Der Inhalt unter upload_path ist kein ${info.contentType ?? 'Bild'} und wurde gelöscht. Erlaubt: ${SUPPORTED_IMAGE_LIST}.`,
    )
  }

  return { path, sha256: sha256Hex(bytes) }
}

/** Fields every pin-creating tool shares: project, article and metadata. */
const pinBaseShape = {
  project_id: z.string().describe('ID des Blog-Projekts, zu dem der Pin gehört.'),
  article_id: z.string().optional().describe('ID des zugehörigen Artikels (optional).'),
  ...metadataShape,
}

type PinBaseInput = z.infer<z.ZodObject<typeof pinBaseShape>>

/**
 * The shared core of every pin-creating tool: insert a pin for an image already
 * stored in the tenant folder and attach the given metadata. Complete metadata (Titel, Beschreibung, Board) makes the pin
 * schedulable right away (`metadata_created`); otherwise it stays a `draft`.
 * Never triggers Gemini (ADR-0006).
 */
async function insertPinForImage(
  image: StoredImage,
  input: PinBaseInput,
  ctx: McpUserContext,
): Promise<Pin> {
  const title = cleanText(input.title)
  const description = cleanText(input.description)
  const boardId = cleanText(input.board_id)
  const complete = missingMetadata({ title, description, board: boardId }).length === 0

  return insertAgentPin(
    {
      tenant_id: ctx.tenantId,
      blog_project_id: input.project_id,
      blog_article_id: input.article_id ?? null,
      image_path: image.path,
      image_sha256: image.sha256,
      media_type: 'image',
      title,
      description,
      alt_text: cleanText(input.alt_text),
      alternate_url: cleanText(input.link),
      pinterest_board_id: boardId,
      pinterest_board_name: cleanText(input.board_name),
      synthetic_performer: input.synthetic_performer ?? false,
      ai_modified: input.synthetic_performer ? true : input.ai_modified ?? true,
      status: complete ? 'metadata_created' : 'draft',
      ...provenance(ctx),
    },
    ctx.supabase,
  )
}

/** The mutually exclusive image sources of `create_pin`. */
const IMAGE_SOURCES = ['image_url', 'upload_path', 'image_base64'] as const

/**
 * `create_pin` — create a pin from an image (Spec #115, user stories 28–31;
 * issue #135). The image comes from exactly one source: `image_url` (fetched
 * over HTTPS, `image/*` up to ~20 MB, stored like a UI upload), `upload_path`
 * (an object the agent PUT via `request_pin_upload`) or `image_base64` (inline
 * bytes, for agents that cannot PUT or host a file). Images from a ChatGPT
 * chat go through `create_pin_from_chat_image` instead.
 */
export const createPinTool = defineTool({
  name: 'create_pin',
  aiMetadataOffNote: AI_METADATA_OFF_NOTE,
  description:
    `Legt einen Pin an. Für ein Bild, das im ChatGPT-Chat hochgeladen oder erzeugt wurde, stattdessen create_pin_from_chat_image verwenden. Hier kommt das Bild aus genau einer Quelle: image_url (öffentliche HTTPS-URL, wird geladen; bis ca. 20 MB), upload_path (vorher per request_pin_upload hochgeladen) oder image_base64 (nur für Agenten, die Dateien programmatisch lesen und senden können, ${MAX_BASE64_HINT}; Base64 nie von Hand ausschreiben). Keine URL und keinen Pfad erfinden. Erlaubt: ${SUPPORTED_IMAGE_LIST}. Metadaten sind optional; sind Titel, Beschreibung und Board vollständig, wird der Pin planbar (metadata_created). Stößt nie die automatische Metadaten-Generierung (Gemini) an. Leitfaden: get_image_upload_guide.`,
  inputSchema: {
    image_url: z.string().optional().describe('Öffentliche HTTPS-URL des Pin-Bilds.'),
    upload_path: z
      .string()
      .optional()
      .describe('upload_path aus request_pin_upload, nachdem das Bild hochgeladen wurde.'),
    image_base64: z
      .string()
      .optional()
      .describe(
        `Bilddaten als Base64 (auch als data:-URL), ${MAX_BASE64_HINT}. Nur programmatisch befüllen, nie von Hand ausschreiben. Der Bildtyp wird aus dem Inhalt erkannt.`,
      ),
    ...pinBaseShape,
  },
  handler: async ({ input, ctx }) => {
    const given = IMAGE_SOURCES.filter((key) => !!input[key]?.trim())
    if (given.length !== 1) {
      return errorResult(
        `Genau eins von ${IMAGE_SOURCES.join(', ')} angeben. Bild aus dem ChatGPT-Chat: create_pin_from_chat_image.`,
      )
    }

    const stored =
      given[0] === 'upload_path'
        ? await claimUploadedImage(input.upload_path!, ctx)
        : given[0] === 'image_base64'
          ? await storeImageFromBase64(input.image_base64!, ctx)
          : await storeImageFromUrl(input.image_url!, ctx)
    if (!('path' in stored)) return stored

    try {
      return jsonResult(pinToResult(await insertPinForImage(stored, input, ctx), ctx))
    } catch (err) {
      // The unique index is the race-proof backstop when two create_pin calls
      // claim the same upload_path at once (the pre-check can let both through).
      if (err instanceof PinImagePathConflictError) {
        return errorResult(
          'upload_path wird bereits von einem Pin verwendet. Für einen weiteren Pin request_pin_upload erneut aufrufen.',
        )
      }
      throw err
    }
  },
})

/**
 * `create_pin_from_chat_image` — create a pin from an image in a ChatGPT chat
 * (uploaded or generated). `image_file` is listed in
 * `_meta["openai/fileParams"]`, so the client hydrates it with a file object;
 * the server fetches the short-lived `download_url`. Same metadata and status
 * logic as `create_pin`. A value that is no file object (e.g. the string
 * `"chat_upload"`) is answered with an error naming the fallbacks.
 */
export const createPinFromChatImageTool = defineTool({
  name: 'create_pin_from_chat_image',
  aiMetadataOffNote: AI_METADATA_OFF_NOTE,
  description:
    `Legt einen Pin aus einem Bild an, das in diesem Chat hochgeladen oder erzeugt wurde (z. B. in ChatGPT). Für mehrere Bilder create_pins_from_chat_images verwenden. Nur für solche Chat-Bilder; für öffentliche URLs oder lokale Dateien create_pin verwenden. Das Feld image_file füllt der Client (ChatGPT) selbst mit der Datei: nie eine URL, einen Pfad oder eine ID erfinden oder von Hand eintragen. Erlaubt: ${SUPPORTED_IMAGE_LIST}, bis ca. 20 MB. Kommt die Datei nicht an, nennt der Fehler die Alternativen. Metadaten sind optional; sind Titel, Beschreibung und Board vollständig, wird der Pin planbar (metadata_created). Stößt nie die automatische Metadaten-Generierung (Gemini) an.`,
  inputSchema: {
    image_file: lenientImageFileSchema,
    ...pinBaseShape,
  },
  meta: { 'openai/fileParams': ['image_file'] },
  handler: async ({ input, ctx }) => {
    const image = await loadChatImage(input.image_file, 'image_file', ctx)
    if (!('sha256' in image)) return image
    const pin = await insertPinForImage(await storeLoadedImage(image, ctx), input, ctx)
    return jsonResult(pinToResult(pin, ctx))
  },
})

/**
 * The bulk file list, lenient like {@link lenientImageFileSchema}: a value that
 * is no list becomes an empty one, malformed elements are salvaged one by one,
 * and a list over the limit reaches the handler, which answers with a hint.
 */
const lenientImageFilesSchema = z
  .array(imageFileSchema)
  .max(MAX_BULK_IMAGES)
  .describe(
    'Die Bilder aus diesem Chat, in derselben Reihenfolge wie pins. Der Client (ChatGPT) füllt dieses Feld selbst. Nie eine URL, einen Pfad oder eine ID eintragen.',
  )
  .catch((ctx): ImageFileInput[] => {
    if (!ctx) return undefined as unknown as ImageFileInput[]
    return Array.isArray(ctx.input) ? ctx.input.map(salvageImageFile) : []
  })

/** The metadata of one pin in a bulk call: everything but the shared project. */
const { project_id: projectIdSchema, ...bulkEntryShape } = pinBaseShape

/** Outcome for one image of a bulk call. */
type BulkOutcome =
  | { result: 'created'; pin: Pin }
  | { result: 'skipped'; pin: Pin; reason: string }
  | { result: 'error'; reason: string }

/** Images processed at once: a burst of 10 uploads drained the DB pool on 2026-11-16 (WEI-69). */
const BULK_CONCURRENCY = 3

/**
 * Map `items` with at most `limit` running at once, results in input order.
 * Items start in order, and `task` gets the promises of all earlier results.
 */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number, earlier: ReadonlyArray<Promise<R>>) => Promise<R>,
): Promise<R[]> {
  const results: Promise<R>[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = task(items[index], index, results.slice(0, index))
      await results[index]
    }
  }
  await Promise.all(Array.from({ length: limit }, worker))
  return Promise.all(results)
}

/**
 * Create the pins of a bulk call, one outcome per image. A failure is an outcome
 * and never stops the other images. An image whose content already backs a pin
 * of the project is skipped, so the same batch can be sent again. Of two equal
 * images in one call the earlier one wins, whichever download finishes first.
 */
function createBulkPins(
  files: ImageFileInput[],
  entries: PinBaseInput[],
  ctx: McpUserContext,
): Promise<BulkOutcome[]> {
  const loads: Promise<LoadedImage | ToolResult>[] = []

  /** The pin an equal, earlier image of this call ended up with, if any. */
  async function pinOfEarlierTwin(
    sha256: string,
    earlier: ReadonlyArray<Promise<BulkOutcome>>,
  ): Promise<Pin | null> {
    for (const [index, outcome] of earlier.entries()) {
      const image = await loads[index].catch(() => null)
      if (!image || !('sha256' in image) || image.sha256 !== sha256) continue
      const settled = await outcome
      if (settled.result !== 'error') return settled.pin
    }
    return null
  }

  return mapLimited(files, BULK_CONCURRENCY, async (file, index, earlier): Promise<BulkOutcome> => {
    const position = index + 1
    try {
      loads[index] = loadChatImage(file, `Bild ${position} in image_files`, ctx)
      const image = await loads[index]
      if (!('sha256' in image)) return { result: 'error', reason: image.content[0].text }

      const entry = entries[index]
      const existing =
        (await pinOfEarlierTwin(image.sha256, earlier)) ??
        (await findPinByImageHash(entry.project_id, image.sha256, ctx.supabase))
      if (existing) {
        return {
          result: 'skipped',
          pin: existing,
          reason: `Dieses Bild hängt im Projekt schon am Pin ${existing.id}. Es wurde kein neuer Pin angelegt und der vorhandene nicht geändert.`,
        }
      }

      const pin = await insertPinForImage(await storeLoadedImage(image, ctx), entry, ctx)
      return { result: 'created', pin }
    } catch (err) {
      console.error('[mcp] bulk pin failed', { position, err })
      return {
        result: 'error',
        reason:
          'Der Pin konnte nicht gespeichert werden. project_id, article_id und Board prüfen und denselben Aufruf erneut schicken.',
      }
    }
  })
}

/**
 * `create_pins_from_chat_images` — create several pins from chat images in one
 * call (WEI-207, ADR-0011). Image n belongs to entry n. Same metadata and status
 * logic as `create_pin_from_chat_image`. Creates unscheduled pins only and is
 * safe to repeat once it has answered (two overlapping calls can create doubles), so it runs without the dry-run default of other bulk tools.
 */
export const createPinsFromChatImagesTool = defineTool({
  name: 'create_pins_from_chat_images',
  aiMetadataOffNote: AI_METADATA_OFF_NOTE,
  description:
    `Legt mehrere Pins auf einmal aus Bildern an, die in diesem Chat hochgeladen oder erzeugt wurden (z. B. in ChatGPT). Höchstens ${MAX_BULK_IMAGES} Bilder pro Aufruf, mehr auf mehrere Aufrufe aufteilen. Zuordnung nach Reihenfolge: Bild 1 in image_files gehört zu Eintrag 1 in pins, beide Listen müssen gleich lang sein. Das Feld image_files füllt der Client (ChatGPT) selbst: nie eine URL, einen Pfad oder eine ID erfinden oder von Hand eintragen. Erlaubt: ${SUPPORTED_IMAGE_LIST}, bis ca. 20 MB pro Bild. Das Ergebnis kommt pro Bild: created (angelegt), skipped (dieselbe Datei hängt im Projekt schon an einem Pin) oder error mit Grund. Nach Fehlern denselben Aufruf einfach wiederholen, schon angelegte Bilder werden übersprungen. Absichtliche Doppel: create_pin_from_chat_image. Sind Titel, Beschreibung und Board vollständig, wird ein Pin planbar (metadata_created), sonst bleibt er draft. Plant nie einen Termin und stößt nie die automatische Metadaten-Generierung (Gemini) an.`,
  inputSchema: {
    project_id: projectIdSchema,
    image_files: lenientImageFilesSchema,
    pins: z
      .array(z.object(bulkEntryShape))
      .describe('Metadaten, genau ein Eintrag je Bild in derselben Reihenfolge wie image_files.'),
  },
  meta: { 'openai/fileParams': ['image_files'] },
  handler: async ({ input, ctx }) => {
    const files = input.image_files
    if (files.length === 0) {
      return errorResult(
        `Der Client hat die Dateien nicht übergeben: image_files muss eine Liste von Datei-Objekten sein, die ChatGPT selbst füllt. Keine URL oder ID selbst eintragen. ${CHAT_FILE_FALLBACKS}`,
      )
    }
    if (files.length > MAX_BULK_IMAGES) {
      return errorResult(
        `Höchstens ${MAX_BULK_IMAGES} Bilder pro Aufruf, es kamen ${files.length}. Es wurde nichts angelegt. Bitte auf mehrere Aufrufe aufteilen.`,
      )
    }
    if (files.length !== input.pins.length) {
      return errorResult(
        `Es kamen ${files.length} Bilder, aber ${input.pins.length} Einträge in pins. Es wurde nichts angelegt. Jedes Bild braucht genau einen Eintrag in derselben Reihenfolge.`,
      )
    }

    const entries = input.pins.map((pin) => ({ ...pin, project_id: input.project_id }))
    const outcomes = await createBulkPins(files, entries, ctx)

    return jsonResult({
      results: outcomes.map((outcome, index) => ({
        position: index + 1,
        ...outcome,
        ...('pin' in outcome ? { pin: pinToResult(outcome.pin, ctx) } : {}),
      })),
    })
  },
})

/**
 * `set_pin_metadata` — write agent-formulated metadata and make the pin
 * schedulable (Spec #115, user stories 32–34). Merges the given fields with the
 * pin's current values; when Titel, Beschreibung and Board are all present the
 * pin becomes `metadata_created`, otherwise the missing fields are reported.
 * Never triggers Gemini (ADR-0006).
 */
export const setPinMetadataTool = defineTool({
  name: 'set_pin_metadata',
  aiMetadataOffNote: AI_METADATA_OFF_NOTE,
  description:
    'Hinterlegt selbst formulierte Metadaten an einem Pin und macht ihn planbar. Sind Titel, Beschreibung und Board (zusammen mit den bestehenden Werten) vollständig, bekommt der Pin den Status metadata_created; fehlen Felder, kommt ein Fehler mit der Liste der fehlenden Felder. Stößt nie Gemini an.',
  inputSchema: {
    pin_id: z.string().describe('ID des Pins.'),
    ...metadataShape,
  },
  handler: async ({ input, ctx }) => {
    let existing: Pin
    try {
      existing = await getPin(input.pin_id, ctx.supabase)
    } catch {
      return errorResult('Pin nicht gefunden oder kein Zugriff.')
    }

    const patch = metadataPatch(input)
    const title =
      patch.title !== undefined ? patch.title : cleanText(existing.title)
    const description =
      patch.description !== undefined ? patch.description : cleanText(existing.description)
    const board =
      patch.pinterest_board_id !== undefined
        ? patch.pinterest_board_id
        : cleanText(existing.pinterest_board_id)

    const missing = missingMetadata({ title, description, board })
    if (missing.length > 0) {
      return errorResult(`Unvollständige Metadaten. Es fehlen: ${missing.join(', ')}.`)
    }

    const pin = await updateAgentPin(
      input.pin_id,
      { ...patch, status: 'metadata_created', ...provenance(ctx) },
      ctx.supabase,
    )
    return jsonResult(pinToResult(pin, ctx))
  },
})

/**
 * `update_pin` — change individual fields of a pin: Titel, Beschreibung, Link,
 * Board, Alt-Text, KI-Kennzeichnung (Spec #115, user story 35). A free patch: it
 * does not re-evaluate the pin's status. Never triggers Gemini (ADR-0006).
 */
export const updatePinTool = defineTool({
  name: 'update_pin',
  description:
    'Ändert einzelne Felder eines Pins: Titel, Beschreibung, Link, Board (board_id/board_name), Alt-Text und KI-Kennzeichnung. Nur mitgegebene Felder werden geändert; der Status bleibt unverändert.',
  inputSchema: {
    pin_id: z.string().describe('ID des Pins.'),
    ...metadataShape,
  },
  handler: async ({ input, ctx }) => {
    const patch = metadataPatch(input)
    if (Object.keys(patch).length === 0) {
      return errorResult('Keine Felder zum Ändern angegeben.')
    }

    const pin = await updateAgentPin(
      input.pin_id,
      { ...patch, ...provenance(ctx) },
      ctx.supabase,
    )
    return jsonResult(pinToResult(pin, ctx))
  },
})
