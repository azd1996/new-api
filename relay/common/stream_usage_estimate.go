package common

// StreamUsageEstimate records which side of a Claude stream's usage the
// gateway estimated locally because the upstream did not report it. Input and
// output are kept apart: an estimated input means the stream never delivered
// input usage (for example the client left before message_start), while an
// estimated output only replaces a missing or truncated output count.
type StreamUsageEstimate struct {
	// Input is set when the upstream reported no input usage and the request's
	// pre-counted prompt tokens were billed instead.
	Input bool
	// InputTokens is the estimated input that was billed.
	InputTokens int
	// Output is set when the upstream output count was missing or behind the
	// streamed content and the locally counted output was billed instead.
	Output bool
	// OutputTokens is the estimated output that was billed.
	OutputTokens int
	// UpstreamOutputTokens is the output the upstream had reported before the
	// estimate replaced it.
	UpstreamOutputTokens int
}

// Estimated reports whether any side of the usage was estimated.
func (e *StreamUsageEstimate) Estimated() bool {
	return e != nil && (e.Input || e.Output)
}
