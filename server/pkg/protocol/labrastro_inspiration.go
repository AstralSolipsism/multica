package protocol

// EventInspirationUpdated tells a workspace that its inspiration library
// changed through the Labrastro proxy: an ingest, a review decision, a
// concept or mount edit, or the management agent binding. The page and its
// badges refetch on it.
const EventInspirationUpdated = "inspiration:updated"
