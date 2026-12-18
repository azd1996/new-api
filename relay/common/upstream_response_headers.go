package common

import (
	"net/http"
	"strings"
	"unicode/utf8"
)

type UpstreamResponseHeaderResult struct {
	Status string   `json:"status"`
	Values []string `json:"values,omitempty"`
}

// BeginUpstreamResponseHeaderDetection starts with unavailable results, even
// if the attempt never receives a response.
func (info *RelayInfo) BeginUpstreamResponseHeaderDetection(names []string) {
	if len(names) == 0 {
		info.UpstreamResponseHeaders = nil
		return
	}
	info.UpstreamResponseHeaders = make(map[string]UpstreamResponseHeaderResult, len(names))
	for _, name := range names {
		info.UpstreamResponseHeaders[name] = UpstreamResponseHeaderResult{Status: "unavailable"}
	}
}

func (info *RelayInfo) CaptureUpstreamResponseHeaders(resp *http.Response) {
	if resp == nil {
		return
	}
	for name := range info.UpstreamResponseHeaders {
		result := UpstreamResponseHeaderResult{Status: "missing"}
		for _, value := range resp.Header.Values(name) {
			value = strings.TrimSpace(value)
			if value == "" {
				continue
			}
			if len(value) > 512 {
				end := 512
				for end > 0 && !utf8.RuneStart(value[end]) {
					end--
				}
				value = value[:end] + "…"
			}
			result.Status = "received"
			result.Values = append(result.Values, value)
			if len(result.Values) == 4 {
				break
			}
		}
		info.UpstreamResponseHeaders[name] = result
	}
}

func (info *RelayInfo) CaptureUpstreamResponseHeaderValue(name, value string) {
	name = strings.ToLower(name)
	result, configured := info.UpstreamResponseHeaders[name]
	if !configured {
		return
	}
	value = strings.TrimSpace(value)
	if value == "" {
		return
	}
	if len(value) > 512 {
		end := 512
		for end > 0 && !utf8.RuneStart(value[end]) {
			end--
		}
		value = value[:end] + "…"
	}
	result.Status = "received"
	if len(result.Values) < 4 {
		result.Values = append(result.Values, value)
	}
	info.UpstreamResponseHeaders[name] = result
}
