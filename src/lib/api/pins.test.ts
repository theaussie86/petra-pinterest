import { supabase } from '@/lib/supabase'
import { ensureProfile } from '@/lib/auth'
import {
  getPinsPaginated,
  getPinStatusCounts,
  getPinStatusesById,
  listPins,
  getPinsByProject,
  getPinsByArticle,
  getPin,
  createPin,
  createPins,
  updatePin,
  deletePin,
  deletePins,
  updatePinStatus,
  updatePinsStatus,
  uploadPinMedia,
  uploadPinImageBytes,
  imageExtensionFor,
  insertAgentPin,
  findPinByImageHash,
  updateAgentPin,
  getPinImageUrl,
  detectImageKind,
  imageBytesMatchType,
  PinImagePathConflictError,
} from './pins'
import { createMockQueryBuilder, createMockStorageBucket } from '@/test/mocks/supabase'
import { buildPin, buildPinInsert } from '@/test/factories'

// Shared `from` mock so reads (via getSupabaseClient → supabase-iso) and
// mutations (via the browser `supabase` client) hit the same query builder.
const { mockFrom, mockGetSupabaseClient } = vi.hoisted(() => {
  const from = vi.fn()
  return {
    mockFrom: from,
    mockGetSupabaseClient: vi.fn(() => ({ from })),
  }
})

vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: mockFrom,
    storage: { from: vi.fn() },
    rpc: vi.fn(),
    auth: { getUser: vi.fn() },
  },
}))

// Reads use the isomorphic selector (ADR 0003). Mock it to return a client
// whose `from` is the shared mock above, so loader-prefetched reads resolve
// the SSR session instead of the browser singleton.
vi.mock('@/lib/supabase-iso', () => ({
  getSupabaseClient: mockGetSupabaseClient,
}))

vi.mock('@/lib/auth', () => ({
  ensureProfile: vi.fn().mockResolvedValue({ tenant_id: 'test-tenant-id' }),
}))

// Write paths reconcile the MQ publish job through this server fn (issue #104).
const { mockSyncPublishJobsFn } = vi.hoisted(() => ({
  mockSyncPublishJobsFn: vi.fn().mockResolvedValue({ synced: 0, failed: 0 }),
}))
vi.mock('@/lib/server/publish-sync', () => ({
  syncPublishJobsFn: mockSyncPublishJobsFn,
}))

const mockStorageFrom = vi.mocked(supabase.storage.from)

describe('SSR-authenticated reads (ADR 0003)', () => {
  it('routes the loader-prefetched pin reads through the isomorphic client', async () => {
    const qb = createMockQueryBuilder({ data: [buildPin()] })
    mockFrom.mockReturnValue(qb as any)
    mockGetSupabaseClient.mockClear()

    // The three reads behind this slice's SSR loaders: pins list, calendar,
    // and pin detail. Each must select the cookie-bound server client under SSR.
    await getPinsPaginated('project-1')
    await getPinsByProject('project-1')
    await getPin('pin-1')

    expect(mockGetSupabaseClient).toHaveBeenCalledTimes(3)
  })
})

describe('getPinsPaginated() — reaching pins past the recent-days window', () => {
  it('backfills older pins when the recent-days window underfills the first page', async () => {
    const recent = [buildPin({ id: 'recent', created_at: '2026-06-09T00:00:00Z' })]
    const older = [
      buildPin({ id: 'old1', created_at: '2026-05-01T00:00:00Z' }),
      buildPin({ id: 'old2', created_at: '2026-04-01T00:00:00Z' }),
    ]
    const windowQb = createMockQueryBuilder({ data: recent })
    const olderQb = createMockQueryBuilder({ data: older })
    mockFrom.mockReturnValueOnce(windowQb as any).mockReturnValueOnce(olderQb as any)

    const createdAfter = new Date('2026-06-07T00:00:00Z')
    const result = await getPinsPaginated('project-1', { createdAfter, limit: 20 })

    // The sparse window (1 recent pin) is backfilled with older pins so the
    // whole project stays reachable rather than stranding pre-window pins.
    expect(result.pins.map((p) => p.id)).toEqual(['recent', 'old1', 'old2'])
    // The backfill query targets pins strictly older than the window boundary,
    // so nothing is duplicated or skipped across the join.
    expect(olderQb.lt).toHaveBeenCalledWith('created_at', createdAfter.toISOString())
  })

  it('returns every pin when the whole project predates the window (empty window page)', async () => {
    // A legacy project migrated from Airtable: all ~100 pins are older than 3 days,
    // so the windowed first page is empty. They must still be reachable.
    const older = [buildPin({ id: 'old1' }), buildPin({ id: 'old2' })]
    const windowQb = createMockQueryBuilder({ data: [] })
    const olderQb = createMockQueryBuilder({ data: older })
    mockFrom.mockReturnValueOnce(windowQb as any).mockReturnValueOnce(olderQb as any)

    const result = await getPinsPaginated('project-1', {
      createdAfter: new Date('2026-06-07T00:00:00Z'),
    })

    expect(result.pins.map((p) => p.id)).toEqual(['old1', 'old2'])
  })

  it('does not backfill when the recent-days window already fills the page', async () => {
    const full = Array.from({ length: 21 }, (_, i) =>
      buildPin({ id: `p${i}`, created_at: `2026-06-${10 - (i % 9)}T00:00:00Z` }),
    )
    const windowQb = createMockQueryBuilder({ data: full })
    mockFrom.mockReturnValueOnce(windowQb as any)

    const result = await getPinsPaginated('project-1', { createdAfter: new Date(), limit: 20 })

    // 21 rows for a 20-limit page → there's more within the window already, so
    // no second (backfill) query and the cursor flows from the last shown pin.
    expect(mockFrom).toHaveBeenCalledTimes(1)
    expect(result.pins).toHaveLength(20)
    expect(result.nextCursor).toBe(full[19].created_at)
  })

  it('pages purely by cursor (no backfill) once past the window', async () => {
    const page = [buildPin({ id: 'c1' })]
    const qb = createMockQueryBuilder({ data: page })
    mockFrom.mockReturnValueOnce(qb as any)

    const result = await getPinsPaginated('project-1', { cursor: '2026-05-01T00:00:00Z', limit: 20 })

    expect(mockFrom).toHaveBeenCalledTimes(1)
    expect(qb.lt).toHaveBeenCalledWith('created_at', '2026-05-01T00:00:00Z')
    expect(result.pins.map((p) => p.id)).toEqual(['c1'])
  })
})

describe('getPinStatusesById()', () => {
  it('reads id + status for the requested pins through the isomorphic (RLS) client', async () => {
    const qb = createMockQueryBuilder({
      data: [
        { id: 'pin-1', status: 'metadata_created' },
        { id: 'pin-2', status: 'generating_metadata' },
      ],
    })
    mockFrom.mockReturnValue(qb as any)
    mockGetSupabaseClient.mockClear()

    const result = await getPinStatusesById(['pin-1', 'pin-2'])

    expect(mockGetSupabaseClient).toHaveBeenCalled()
    expect(mockFrom).toHaveBeenCalledWith('pins')
    expect(qb.select).toHaveBeenCalledWith('id, status')
    expect(qb.in).toHaveBeenCalledWith('id', ['pin-1', 'pin-2'])
    expect(result).toEqual([
      { id: 'pin-1', status: 'metadata_created' },
      { id: 'pin-2', status: 'generating_metadata' },
    ])
  })

  it('returns an empty array without querying when given no ids', async () => {
    mockFrom.mockClear()

    const result = await getPinStatusesById([])

    expect(result).toEqual([])
    expect(mockFrom).not.toHaveBeenCalled()
  })
})

describe('getPinStatusCounts()', () => {
  it('returns per-status totals for the project, counting the full pin set', async () => {
    // A status-only read of every pin in the project — independent of the
    // paginated list, so the tab badges reflect true totals (issue #67).
    const qb = createMockQueryBuilder({
      data: [
        { status: 'draft' },
        { status: 'draft' },
        { status: 'published' },
        { status: 'metadata_created' },
        { status: 'generating_metadata' },
      ],
    })
    mockFrom.mockReturnValue(qb as any)

    const result = await getPinStatusCounts('project-1')

    expect(mockFrom).toHaveBeenCalledWith('pins')
    expect(qb.select).toHaveBeenCalledWith('status')
    expect(qb.eq).toHaveBeenCalledWith('blog_project_id', 'project-1')
    expect(result).toEqual({
      draft: 2,
      published: 1,
      metadata_created: 1,
      generating_metadata: 1,
    })
  })

  it('routes through the isomorphic client so the count respects tenant RLS (SSR-auth read)', async () => {
    const qb = createMockQueryBuilder({ data: [] })
    mockFrom.mockReturnValue(qb as any)
    mockGetSupabaseClient.mockClear()

    await getPinStatusCounts('project-1')

    expect(mockGetSupabaseClient).toHaveBeenCalled()
  })

  it('returns an empty map for a project with no pins', async () => {
    const qb = createMockQueryBuilder({ data: [] })
    mockFrom.mockReturnValue(qb as any)

    expect(await getPinStatusCounts('project-1')).toEqual({})
  })

  it('throws on error', async () => {
    const qb = createMockQueryBuilder({ error: { message: 'fail' } })
    mockFrom.mockReturnValue(qb as any)

    await expect(getPinStatusCounts('p-1')).rejects.toEqual({ message: 'fail' })
  })
})

describe('getPinsByProject()', () => {
  it('queries pins filtered by project, ordered by created_at desc', async () => {
    const pins = [buildPin()]
    const qb = createMockQueryBuilder({ data: pins })
    mockFrom.mockReturnValue(qb as any)

    const result = await getPinsByProject('project-1')

    expect(result).toEqual(pins)
    expect(mockFrom).toHaveBeenCalledWith('pins')
    expect(qb.select).toHaveBeenCalledWith('*')
    expect(qb.eq).toHaveBeenCalledWith('blog_project_id', 'project-1')
    expect(qb.order).toHaveBeenCalledWith('created_at', { ascending: false })
  })

  it('throws on error', async () => {
    const qb = createMockQueryBuilder({ error: { message: 'fail' } })
    mockFrom.mockReturnValue(qb as any)

    await expect(getPinsByProject('p-1')).rejects.toEqual({ message: 'fail' })
  })
})

describe('getPinsByArticle()', () => {
  it('queries pins filtered by article with dual ordering', async () => {
    const pins = [buildPin()]
    const qb = createMockQueryBuilder({ data: pins })
    mockFrom.mockReturnValue(qb as any)

    const result = await getPinsByArticle('article-1')

    expect(result).toEqual(pins)
    expect(qb.eq).toHaveBeenCalledWith('blog_article_id', 'article-1')
    expect(qb.order).toHaveBeenCalledWith('scheduled_at', { ascending: false, nullsFirst: false })
    expect(qb.order).toHaveBeenCalledWith('created_at', { ascending: false })
  })
})

describe('getPin()', () => {
  it('fetches a single pin by id', async () => {
    const pin = buildPin({ id: 'pin-42' })
    const qb = createMockQueryBuilder({ data: pin })
    mockFrom.mockReturnValue(qb as any)

    const result = await getPin('pin-42')

    expect(result).toEqual(pin)
    expect(qb.eq).toHaveBeenCalledWith('id', 'pin-42')
    expect(qb.single).toHaveBeenCalled()
  })
})

describe('createPin()', () => {
  it('calls ensureProfile, inserts with tenant_id, returns created pin', async () => {
    const input = buildPinInsert()
    const created = buildPin()
    const qb = createMockQueryBuilder({ data: created })
    mockFrom.mockReturnValue(qb as any)

    const result = await createPin(input)

    expect(ensureProfile).toHaveBeenCalled()
    expect(qb.insert).toHaveBeenCalledWith(
      expect.objectContaining({ tenant_id: 'test-tenant-id' }),
    )
    expect(qb.select).toHaveBeenCalled()
    expect(qb.single).toHaveBeenCalled()
    expect(result).toEqual(created)
  })
})

describe('createPins()', () => {
  it('bulk inserts pins with tenant_id on each', async () => {
    const inputs = [buildPinInsert(), buildPinInsert()]
    const created = [buildPin(), buildPin()]
    const qb = createMockQueryBuilder({ data: created })
    mockFrom.mockReturnValue(qb as any)

    const result = await createPins(inputs)

    expect(ensureProfile).toHaveBeenCalled()
    const insertArg = vi.mocked(qb.insert).mock.calls[0][0] as any[]
    expect(insertArg).toHaveLength(2)
    expect(insertArg[0]).toHaveProperty('tenant_id', 'test-tenant-id')
    expect(insertArg[1]).toHaveProperty('tenant_id', 'test-tenant-id')
    expect(result).toEqual(created)
  })
})

describe('updatePin()', () => {
  it('updates pin by id and returns updated row', async () => {
    const updated = buildPin({ title: 'New Title' })
    const qb = createMockQueryBuilder({ data: updated })
    mockFrom.mockReturnValue(qb as any)

    const result = await updatePin({ id: 'pin-1', title: 'New Title' })

    expect(qb.update).toHaveBeenCalledWith({ title: 'New Title' })
    expect(qb.eq).toHaveBeenCalledWith('id', 'pin-1')
    expect(result).toEqual(updated)
  })

  it('persists AI disclosure booleans and round-trips them on load', async () => {
    // Save: synthetic performer on, ai_modified on
    const stored = buildPin({ id: 'pin-1', ai_modified: true, synthetic_performer: true })
    const qb = createMockQueryBuilder({ data: stored })
    mockFrom.mockReturnValue(qb as any)

    const result = await updatePin({
      id: 'pin-1',
      ai_modified: true,
      synthetic_performer: true,
    })

    // Both booleans are written to the pins row...
    expect(qb.update).toHaveBeenCalledWith({
      ai_modified: true,
      synthetic_performer: true,
    })
    // ...and survive the load round-trip.
    expect(result.ai_modified).toBe(true)
    expect(result.synthetic_performer).toBe(true)
  })
})

describe('deletePin()', () => {
  it('fetches image_path, removes from storage, then deletes row', async () => {
    const storageBucket = createMockStorageBucket()
    mockStorageFrom.mockReturnValue(storageBucket as any)

    // First call: fetch image_path
    const fetchQb = createMockQueryBuilder({ data: { image_path: 'tenant/img.png' } })
    // Second call: delete row
    const deleteQb = createMockQueryBuilder({ data: null })

    mockFrom.mockReturnValueOnce(fetchQb as any).mockReturnValueOnce(deleteQb as any)

    await deletePin('pin-1')

    expect(fetchQb.select).toHaveBeenCalledWith('image_path')
    expect(fetchQb.eq).toHaveBeenCalledWith('id', 'pin-1')
    expect(storageBucket.remove).toHaveBeenCalledWith(['tenant/img.png'])
    expect(deleteQb.delete).toHaveBeenCalled()
  })

  it('skips storage removal when image_path is null', async () => {
    const storageBucket = createMockStorageBucket()
    mockStorageFrom.mockReturnValue(storageBucket as any)

    const fetchQb = createMockQueryBuilder({ data: { image_path: null } })
    const deleteQb = createMockQueryBuilder({ data: null })

    mockFrom.mockReturnValueOnce(fetchQb as any).mockReturnValueOnce(deleteQb as any)

    await deletePin('pin-1')

    expect(storageBucket.remove).not.toHaveBeenCalled()
  })
})

describe('deletePins()', () => {
  it('fetches paths, removes from storage, then deletes rows', async () => {
    const storageBucket = createMockStorageBucket()
    mockStorageFrom.mockReturnValue(storageBucket as any)

    const fetchQb = createMockQueryBuilder({
      data: [{ image_path: 'a.png' }, { image_path: null }, { image_path: 'b.png' }],
    })
    const deleteQb = createMockQueryBuilder({ data: null })

    mockFrom.mockReturnValueOnce(fetchQb as any).mockReturnValueOnce(deleteQb as any)

    await deletePins(['p1', 'p2', 'p3'])

    expect(storageBucket.remove).toHaveBeenCalledWith(['a.png', 'b.png'])
    expect(deleteQb.delete).toHaveBeenCalled()
    expect(deleteQb.in).toHaveBeenCalledWith('id', ['p1', 'p2', 'p3'])
  })
})

describe('updatePinStatus()', () => {
  it('updates status for a single pin', async () => {
    const updated = buildPin({ status: 'published' })
    const qb = createMockQueryBuilder({ data: updated })
    mockFrom.mockReturnValue(qb as any)

    const result = await updatePinStatus('pin-1', 'published')

    expect(qb.update).toHaveBeenCalledWith({ status: 'published' })
    expect(qb.eq).toHaveBeenCalledWith('id', 'pin-1')
    expect(result).toEqual(updated)
  })
})

describe('updatePinsStatus()', () => {
  it('bulk updates status for multiple pins', async () => {
    const qb = createMockQueryBuilder({ data: null })
    mockFrom.mockReturnValue(qb as any)

    await updatePinsStatus(['p1', 'p2'], 'draft')

    expect(qb.update).toHaveBeenCalledWith({ status: 'draft' })
    expect(qb.in).toHaveBeenCalledWith('id', ['p1', 'p2'])
  })
})

describe('MQ publish-job sync on write paths (issue #104)', () => {
  beforeEach(() => {
    mockSyncPublishJobsFn.mockClear()
    mockSyncPublishJobsFn.mockResolvedValue({ synced: 0, failed: 0 })
  })

  it('updatePin reconciles the touched pin', async () => {
    const qb = createMockQueryBuilder({ data: buildPin({ id: 'pin-1' }) })
    mockFrom.mockReturnValue(qb as any)

    await updatePin({ id: 'pin-1', scheduled_at: '2026-10-20T09:00:00.000Z' })

    expect(mockSyncPublishJobsFn).toHaveBeenCalledWith({ data: { pinIds: ['pin-1'] } })
  })

  it('updatePinStatus reconciles the touched pin', async () => {
    const qb = createMockQueryBuilder({ data: buildPin({ id: 'pin-1', status: 'draft' }) })
    mockFrom.mockReturnValue(qb as any)

    await updatePinStatus('pin-1', 'draft')

    expect(mockSyncPublishJobsFn).toHaveBeenCalledWith({ data: { pinIds: ['pin-1'] } })
  })

  it('updatePinsStatus reconciles every touched pin', async () => {
    const qb = createMockQueryBuilder({ data: null })
    mockFrom.mockReturnValue(qb as any)

    await updatePinsStatus(['p1', 'p2'], 'draft')

    expect(mockSyncPublishJobsFn).toHaveBeenCalledWith({ data: { pinIds: ['p1', 'p2'] } })
  })

  it('deletePin reconciles the removed pin', async () => {
    mockStorageFrom.mockReturnValue(createMockStorageBucket() as any)
    const fetchQb = createMockQueryBuilder({ data: { image_path: null } })
    const deleteQb = createMockQueryBuilder({ data: null })
    mockFrom.mockReturnValueOnce(fetchQb as any).mockReturnValueOnce(deleteQb as any)

    await deletePin('pin-1')

    expect(mockSyncPublishJobsFn).toHaveBeenCalledWith({ data: { pinIds: ['pin-1'] } })
  })

  it('deletePins reconciles every removed pin', async () => {
    mockStorageFrom.mockReturnValue(createMockStorageBucket() as any)
    const fetchQb = createMockQueryBuilder({ data: [{ image_path: null }] })
    const deleteQb = createMockQueryBuilder({ data: null })
    mockFrom.mockReturnValueOnce(fetchQb as any).mockReturnValueOnce(deleteQb as any)

    await deletePins(['p1', 'p2'])

    expect(mockSyncPublishJobsFn).toHaveBeenCalledWith({ data: { pinIds: ['p1', 'p2'] } })
  })

  it('does not break the mutation when the sync fails', async () => {
    mockSyncPublishJobsFn.mockRejectedValueOnce(new Error('mq down'))
    const qb = createMockQueryBuilder({ data: buildPin({ id: 'pin-1' }) })
    mockFrom.mockReturnValue(qb as any)

    await expect(
      updatePin({ id: 'pin-1', scheduled_at: '2026-10-20T09:00:00.000Z' }),
    ).resolves.toBeDefined()
  })

  it('does not sync when the write itself fails', async () => {
    const qb = createMockQueryBuilder({ data: null, error: { message: 'denied' } })
    mockFrom.mockReturnValue(qb as any)

    await expect(updatePin({ id: 'pin-1', title: 'x' })).rejects.toBeDefined()
    expect(mockSyncPublishJobsFn).not.toHaveBeenCalled()
  })
})

describe('uploadPinMedia()', () => {
  it('uploads file to storage and returns path', async () => {
    const storageBucket = createMockStorageBucket()
    mockStorageFrom.mockReturnValue(storageBucket as any)

    const file = new File(['data'], 'photo.jpg', { type: 'image/jpeg' })
    const path = await uploadPinMedia(file, 'tenant-1')

    expect(mockStorageFrom).toHaveBeenCalledWith('pin-images')
    expect(storageBucket.upload).toHaveBeenCalledWith(expect.stringContaining('tenant-1/'), file)
    expect(path).toMatch(/^tenant-1\/.*\.jpg$/)
  })

  it('throws when upload fails', async () => {
    const storageBucket = createMockStorageBucket({ uploadError: { message: 'too large' } })
    mockStorageFrom.mockReturnValue(storageBucket as any)

    const file = new File(['data'], 'photo.png')

    await expect(uploadPinMedia(file, 't')).rejects.toEqual({ message: 'too large' })
  })
})

describe('getPinImageUrl()', () => {
  it('returns public URL for a path', () => {
    const storageBucket = createMockStorageBucket()
    mockStorageFrom.mockReturnValue(storageBucket as any)

    const url = getPinImageUrl('tenant/image.png')

    expect(mockStorageFrom).toHaveBeenCalledWith('pin-images')
    expect(url).toContain('tenant/image.png')
  })
})

describe('getPinStatusCounts() — optional project (MCP account-wide)', () => {
  it('counts across all projects when no projectId is given', async () => {
    const qb = createMockQueryBuilder({
      data: [{ status: 'draft' }, { status: 'published' }, { status: 'draft' }],
    })
    mockFrom.mockReturnValue(qb as any)

    const result = await getPinStatusCounts()

    expect(mockFrom).toHaveBeenCalledWith('pins')
    expect(qb.select).toHaveBeenCalledWith('status')
    // No project filter applied for the tenant-wide count.
    expect(qb.eq).not.toHaveBeenCalled()
    expect(result).toEqual({ draft: 2, published: 1 })
  })

  it('runs against an explicitly passed client (the MCP seam)', async () => {
    const qb = createMockQueryBuilder({ data: [] })
    const explicitFrom = vi.fn().mockReturnValue(qb)
    mockFrom.mockClear()

    await getPinStatusCounts('proj-1', { from: explicitFrom } as any)

    expect(explicitFrom).toHaveBeenCalledWith('pins')
    expect(mockFrom).not.toHaveBeenCalled()
  })
})

describe('listPins() — shared UI/MCP filtered list', () => {
  it('filters by project, status set and scheduled_at range, capped by limit', async () => {
    const qb = createMockQueryBuilder({ data: [buildPin()] })
    mockFrom.mockReturnValue(qb as any)

    await listPins({
      projectId: 'proj-1',
      status: ['metadata_created', 'published'],
      scheduledFrom: '2026-10-20T00:00:00.000Z',
      scheduledTo: '2026-10-27T00:00:00.000Z',
    })

    expect(mockFrom).toHaveBeenCalledWith('pins')
    expect(qb.eq).toHaveBeenCalledWith('blog_project_id', 'proj-1')
    expect(qb.in).toHaveBeenCalledWith('status', ['metadata_created', 'published'])
    expect(qb.gte).toHaveBeenCalledWith('scheduled_at', '2026-10-20T00:00:00.000Z')
    expect(qb.lte).toHaveBeenCalledWith('scheduled_at', '2026-10-27T00:00:00.000Z')
  })

  it('flags has_more when the extra row comes back', async () => {
    const rows = [buildPin({ id: 'p1' }), buildPin({ id: 'p2' }), buildPin({ id: 'p3' })]
    const qb = createMockQueryBuilder({ data: rows })
    mockFrom.mockReturnValue(qb as any)

    const result = await listPins({ limit: 2 })

    expect(result.hasMore).toBe(true)
    expect(result.pins).toHaveLength(2)
  })
})

describe('imageExtensionFor()', () => {
  it('maps common image types and ignores charset suffixes', () => {
    expect(imageExtensionFor('image/png')).toBe('png')
    expect(imageExtensionFor('image/jpeg')).toBe('jpg')
    expect(imageExtensionFor('image/webp')).toBe('webp')
    expect(imageExtensionFor('IMAGE/PNG; charset=binary')).toBe('png')
  })

  it('falls back to jpg for an unmapped image type', () => {
    expect(imageExtensionFor('image/x-weird')).toBe('jpg')
  })
})

describe('detectImageKind() / imageBytesMatchType() — magic bytes (issue #137)', () => {
  const SIGNATURES: Array<[string, string, number[]]> = [
    ['jpeg', 'image/jpeg', [0xff, 0xd8, 0xff, 0x00]],
    ['png', 'image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ['gif', 'image/gif', [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]], // GIF87a
    ['webp', 'image/webp', [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]],
    ['avif', 'image/avif', [0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]],
  ]

  it.each(SIGNATURES)('detects %s and matches its declared type', (kind, type, bytes) => {
    const arr = new Uint8Array(bytes)
    expect(detectImageKind(arr)).toBe(kind)
    expect(imageBytesMatchType(arr, type)).toBe(true)
  })

  it('treats image/jpg as jpeg', () => {
    expect(imageBytesMatchType(new Uint8Array([0xff, 0xd8, 0xff, 0x00]), 'image/jpg')).toBe(true)
  })

  it('returns null / false for content that matches no signature', () => {
    const html = new TextEncoder().encode('<!doctype html>')
    expect(detectImageKind(html)).toBeNull()
    expect(imageBytesMatchType(html, 'image/png')).toBe(false)
  })

  it('rejects bytes that match a different kind than declared', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(imageBytesMatchType(png, 'image/jpeg')).toBe(false)
  })

  it('rejects an unsupported declared type even with matching-looking bytes', () => {
    expect(imageBytesMatchType(new Uint8Array([0xff, 0xd8, 0xff]), 'image/svg+xml')).toBe(false)
  })
})

describe('insertAgentPin() — unique image_path conflict (issue #137)', () => {
  it('maps a 23505 on an image_path index to PinImagePathConflictError', async () => {
    const qb = createMockQueryBuilder({
      data: null,
      error: {
        code: '23505',
        message: 'duplicate key value violates unique constraint "pins_image_path_unique"',
      },
    })
    const client = { from: vi.fn().mockReturnValue(qb) } as any

    await expect(
      insertAgentPin(
        {
          tenant_id: 'tenant-1',
          blog_project_id: 'p1',
          image_path: 'tenant-1/x.png',
          image_sha256: 'a'.repeat(64),
          source: 'mcp',
          oauth_client_id: 'client-abc',
        },
        client,
      ),
    ).rejects.toBeInstanceOf(PinImagePathConflictError)
  })

  it('rethrows an unrelated error untouched', async () => {
    const qb = createMockQueryBuilder({
      data: null,
      error: { code: '23505', message: 'duplicate key on some_other_index' },
    })
    const client = { from: vi.fn().mockReturnValue(qb) } as any

    await expect(
      insertAgentPin(
        {
          tenant_id: 'tenant-1',
          blog_project_id: 'p1',
          image_path: 'tenant-1/x.png',
          image_sha256: 'a'.repeat(64),
          source: 'mcp',
          oauth_client_id: 'client-abc',
        },
        client,
      ),
    ).rejects.not.toBeInstanceOf(PinImagePathConflictError)
  })
})

describe('uploadPinImageBytes() — MCP create_pin', () => {
  it('uploads bytes to the tenant folder with the content type and returns the path', async () => {
    const storageBucket = createMockStorageBucket()
    const explicitStorageFrom = vi.fn().mockReturnValue(storageBucket)
    const client = { storage: { from: explicitStorageFrom } } as any

    const path = await uploadPinImageBytes(
      new ArrayBuffer(8),
      'image/png',
      'tenant-1',
      client,
    )

    expect(explicitStorageFrom).toHaveBeenCalledWith('pin-images')
    expect(path).toMatch(/^tenant-1\/.*\.png$/)
    const [uploadedPath, body, options] = storageBucket.upload.mock.calls[0]
    expect(uploadedPath).toBe(path)
    expect(body).toBeInstanceOf(Uint8Array)
    expect(options).toEqual({ contentType: 'image/png' })
  })

  it('throws when the storage upload fails', async () => {
    const storageBucket = createMockStorageBucket({ uploadError: { message: 'nope' } })
    const client = { storage: { from: vi.fn().mockReturnValue(storageBucket) } } as any

    await expect(
      uploadPinImageBytes(new ArrayBuffer(8), 'image/png', 't', client),
    ).rejects.toEqual({ message: 'nope' })
  })
})

describe('insertAgentPin() — MCP provenance insert', () => {
  it('inserts the pin through the passed client and returns the row', async () => {
    const row = buildPin({ id: 'pin-new', source: 'mcp' })
    const qb = createMockQueryBuilder({ data: row })
    const explicitFrom = vi.fn().mockReturnValue(qb)
    const client = { from: explicitFrom } as any

    const result = await insertAgentPin(
      {
        tenant_id: 'tenant-1',
        blog_project_id: 'p1',
        image_path: 'tenant-1/x.png',
        image_sha256: 'a'.repeat(64),
        source: 'mcp',
        oauth_client_id: 'client-abc',
      },
      client,
    )

    expect(explicitFrom).toHaveBeenCalledWith('pins')
    expect(qb.insert).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'mcp', oauth_client_id: 'client-abc' }),
    )
    expect(result).toEqual(row)
  })
})

describe('findPinByImageHash() — duplicate lookup (ADR-0011)', () => {
  it('returns the oldest non-deleted pin of the project with this content hash', async () => {
    const row = buildPin({ id: 'pin-old' })
    const qb = createMockQueryBuilder({ data: [row] })
    const from = vi.fn().mockReturnValue(qb)

    const result = await findPinByImageHash('p1', 'abc', { from } as any)

    expect(from).toHaveBeenCalledWith('pins')
    expect(qb.eq).toHaveBeenCalledWith('blog_project_id', 'p1')
    expect(qb.eq).toHaveBeenCalledWith('image_sha256', 'abc')
    expect(qb.neq).toHaveBeenCalledWith('status', 'deleted')
    expect(qb.order).toHaveBeenCalledWith('created_at', { ascending: true })
    expect(qb.limit).toHaveBeenCalledWith(1)
    expect(result).toEqual(row)
  })

  it('returns null without a match and throws on a query error', async () => {
    const client = (result: object) =>
      ({ from: vi.fn().mockReturnValue(createMockQueryBuilder(result)) }) as any
    expect(await findPinByImageHash('p1', 'abc', client({ data: [] }))).toBeNull()
    await expect(
      findPinByImageHash('p1', 'abc', client({ data: null, error: { message: 'boom' } })),
    ).rejects.toEqual({ message: 'boom' })
  })
})

describe('updateAgentPin() — MCP provenance update', () => {
  it('updates the pin by id through the passed client', async () => {
    const row = buildPin({ id: 'pin-1', title: 'Neu' })
    const qb = createMockQueryBuilder({ data: row })
    const explicitFrom = vi.fn().mockReturnValue(qb)
    const client = { from: explicitFrom } as any

    const result = await updateAgentPin(
      'pin-1',
      { title: 'Neu', source: 'mcp', oauth_client_id: 'client-abc' },
      client,
    )

    expect(explicitFrom).toHaveBeenCalledWith('pins')
    expect(qb.update).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Neu', source: 'mcp' }),
    )
    expect(qb.eq).toHaveBeenCalledWith('id', 'pin-1')
    expect(result).toEqual(row)
  })
})
