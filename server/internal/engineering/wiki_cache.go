package engineering

import (
	"container/list"
	"crypto/sha256"
	"encoding/binary"
	"sync"

	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// WikiIndexCacheKey content-addresses a project's live wiki symbol table by
// hashing the ordered active page tuples returned live from PostgreSQL.
// Any content edit, rename, move, create, archive or restore changes the
// digest immediately, guaranteeing zero stale reads.
type WikiIndexCacheKey struct {
	WorkspaceID pgtype.UUID
	ProjectID   pgtype.UUID
	Digest      [32]byte
}

func ComputeWikiIndexKey(workspaceID, projectID pgtype.UUID, pages []db.ProjectBaselinePage) WikiIndexCacheKey {
	h := sha256.New()
	var lenBuf [4]byte
	writeLenPrefixed := func(s string) {
		binary.BigEndian.PutUint32(lenBuf[:], uint32(len(s)))
		h.Write(lenBuf[:])
		h.Write([]byte(s))
	}
	for _, p := range pages {
		if p.ArchivedAt.Valid {
			continue
		}
		h.Write(p.ID.Bytes[:])
		h.Write(p.CurrentRevisionID.Bytes[:])
		writeLenPrefixed(p.Slug)
		writeLenPrefixed(p.Title)
	}
	var digest [32]byte
	h.Sum(digest[:0])
	return WikiIndexCacheKey{WorkspaceID: workspaceID, ProjectID: projectID, Digest: digest}
}

type wikiProjectSlot struct {
	workspaceID pgtype.UUID
	projectID   pgtype.UUID
}

type wikiCacheEntry struct {
	slot   wikiProjectSlot
	digest [32]byte
	index  *WikiIndex
}

// WikiIndexCache is a concurrency-safe bounded LRU cache keyed by project slot
// and validated by content digest. Each project occupies at most one slot so
// repeated edits to one project never evict other active projects.
type WikiIndexCache struct {
	mu          sync.Mutex
	maxProjects int
	entries     map[wikiProjectSlot]*list.Element
	lru         list.List
}

func NewWikiIndexCache(maxProjects int) *WikiIndexCache {
	if maxProjects <= 0 {
		maxProjects = 64
	}
	return &WikiIndexCache{
		maxProjects: maxProjects,
		entries:     make(map[wikiProjectSlot]*list.Element, maxProjects),
	}
}

func (c *WikiIndexCache) Get(key WikiIndexCacheKey) (*WikiIndex, bool) {
	slot := wikiProjectSlot{workspaceID: key.WorkspaceID, projectID: key.ProjectID}
	c.mu.Lock()
	defer c.mu.Unlock()
	elem, ok := c.entries[slot]
	if !ok {
		return nil, false
	}
	entry := elem.Value.(*wikiCacheEntry)
	if entry.digest != key.Digest {
		return nil, false
	}
	c.lru.MoveToFront(elem)
	return entry.index, true
}

func (c *WikiIndexCache) Put(key WikiIndexCacheKey, idx *WikiIndex) {
	if idx == nil {
		return
	}
	slot := wikiProjectSlot{workspaceID: key.WorkspaceID, projectID: key.ProjectID}
	c.mu.Lock()
	defer c.mu.Unlock()
	if elem, ok := c.entries[slot]; ok {
		entry := elem.Value.(*wikiCacheEntry)
		entry.digest = key.Digest
		entry.index = idx
		c.lru.MoveToFront(elem)
		return
	}
	if c.lru.Len() >= c.maxProjects {
		oldest := c.lru.Back()
		if oldest != nil {
			oldEntry := oldest.Value.(*wikiCacheEntry)
			delete(c.entries, oldEntry.slot)
			c.lru.Remove(oldest)
		}
	}
	elem := c.lru.PushFront(&wikiCacheEntry{slot: slot, digest: key.Digest, index: idx})
	c.entries[slot] = elem
}

func (c *WikiIndexCache) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lru.Len()
}
