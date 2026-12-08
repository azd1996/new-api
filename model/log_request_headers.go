package model

import (
	"net/http"
	"strings"

	"github.com/QuantumNous/new-api/common"
)

// Limits for the per-customer request-header log configuration.
const (
	maxLogRequestHeaderNames      = 32
	maxLogRequestHeaderNameLength = 128
)

// normalizeLogRequestHeaderNames trims, lowercases and case-insensitively
// deduplicates request header names. Empty entries are dropped. It returns nil
// when nothing remains.
func normalizeLogRequestHeaderNames(names []string) []string {
	normalized := make([]string, 0, len(names))
	seen := make(map[string]struct{}, len(names))
	for _, name := range names {
		name = strings.TrimSpace(strings.ToLower(name))
		if name == "" {
			continue
		}
		if _, exists := seen[name]; exists {
			continue
		}
		seen[name] = struct{}{}
		normalized = append(normalized, name)
	}
	if len(normalized) == 0 {
		return nil
	}
	return normalized
}

// validateLogRequestHeaderNames rejects names that are too long, too numerous
// or not valid HTTP header tokens.
func validateLogRequestHeaderNames(names []string) error {
	if len(names) > maxLogRequestHeaderNames {
		return common.NewMessage("At most {{count}} request headers can be recorded", map[string]any{"count": maxLogRequestHeaderNames})
	}
	for _, name := range names {
		if len(name) > maxLogRequestHeaderNameLength {
			return common.NewMessage("Request header names must be at most {{count}} characters", map[string]any{"count": maxLogRequestHeaderNameLength})
		}
		if !isValidLogRequestHeaderName(name) {
			return common.NewMessage("Request header name {{name}} contains invalid characters", map[string]any{"name": name})
		}
	}
	return nil
}

// logRequestHeaderValues returns the configured headers present on the request,
// keyed by the lowercased header name. Absent or empty headers are omitted.
// It returns nil when nothing is configured or no configured header matches.
func logRequestHeaderValues(names []string, headers http.Header) map[string]string {
	if len(names) == 0 || len(headers) == 0 {
		return nil
	}
	values := make(map[string]string, len(names))
	for _, name := range names {
		name = strings.TrimSpace(strings.ToLower(name))
		if name == "" {
			continue
		}
		value := strings.TrimSpace(headers.Get(name))
		if value == "" {
			continue
		}
		if _, exists := values[name]; exists {
			continue
		}
		values[name] = value
	}
	if len(values) == 0 {
		return nil
	}
	return values
}

// isValidLogRequestHeaderName reports whether name is a valid HTTP header
// token (RFC 7230 section 3.2.6).
func isValidLogRequestHeaderName(name string) bool {
	for _, r := range name {
		if r <= 31 || r >= 127 {
			return false
		}
		switch r {
		case ' ', '(', ')', '<', '>', '@', ',', ';', ':', '\\', '"', '/', '[', ']', '?', '=', '{', '}':
			return false
		}
	}
	return true
}
