package provider

// EventKind identifies independent domain invalidations. Events are hints to
// read the authoritative snapshot, never restoration or delivery authority.
type EventKind string

const (
	EventStatusChanged    EventKind = "status"
	EventHistoryChanged   EventKind = "history"
	EventUsageChanged     EventKind = "usage"
	EventQuotaChanged     EventKind = "quota"
	EventIdentityObserved EventKind = "identity"
	EventDeliveryChanged  EventKind = "delivery"
)

type Event struct {
	Kind         EventKind
	Provider     ID
	RuntimeToken string
	// Provider-local session ID for observations/usage; canonical target key
	// for file_instruction delivery.
	SessionID    string
	Revision     uint64
	ReviewID     string
	ReportID     string
	DeliveryKind string
}

// EventSink is installed before a provider starts its observers. Producers
// publish after releasing their state mutex and do not wait on the WebView.
type EventSink func(Event)
