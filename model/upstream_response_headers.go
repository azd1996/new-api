package model

import (
	"errors"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"golang.org/x/net/http/httpguts"
)

func normalizeChannelUpstreamResponseHeaderRules(rules []dto.ChannelUpstreamResponseHeaderRule) []dto.ChannelUpstreamResponseHeaderRule {
	if rules == nil {
		return nil
	}
	normalized := make([]dto.ChannelUpstreamResponseHeaderRule, 0, len(rules))
	for _, rule := range rules {
		rule.Endpoint = strings.ToLower(strings.TrimSpace(rule.Endpoint))
		rule.Mode = strings.ToLower(strings.TrimSpace(rule.Mode))
		headers := make([]string, 0, len(rule.Headers))
		for _, name := range rule.Headers {
			name = strings.ToLower(strings.TrimSpace(name))
			if name != "" && !slices.Contains(headers, name) {
				headers = append(headers, name)
			}
		}
		rule.Headers = headers
		normalized = append(normalized, rule)
	}
	return normalized
}

func validateChannelUpstreamResponseHeaderRules(rules []dto.ChannelUpstreamResponseHeaderRule) error {
	if len(rules) > 32 {
		return errors.New("too many upstream response header rules")
	}
	for _, rule := range rules {
		if !slices.Contains([]string{"messages", "chat_completions", "responses"}, rule.Endpoint) {
			return errors.New("invalid upstream response header endpoint")
		}
		if !slices.Contains([]string{"stream", "non_stream", "both"}, rule.Mode) {
			return errors.New("invalid upstream response header mode")
		}
		if len(rule.Headers) == 0 || len(rule.Headers) > 32 {
			return errors.New("invalid upstream response header count")
		}
		for _, name := range rule.Headers {
			if len(name) > 128 || name == "*" || !httpguts.ValidHeaderFieldName(name) {
				return errors.New("invalid upstream response header name")
			}
			switch name {
			case "authorization", "proxy-authorization", "cookie", "set-cookie", "api-key", "x-api-key", "x-auth-token", "x-amz-security-token":
				return errors.New("sensitive upstream response header cannot be recorded")
			}
		}
	}
	return nil
}

func ChannelUpstreamResponseHeaderNames(rules []dto.ChannelUpstreamResponseHeaderRule, endpoint string, stream bool) []string {
	rules = normalizeChannelUpstreamResponseHeaderRules(rules)
	if validateChannelUpstreamResponseHeaderRules(rules) != nil {
		return nil
	}
	mode := "non_stream"
	if stream {
		mode = "stream"
	}
	var names []string
	for _, rule := range rules {
		if rule.Endpoint != endpoint || (rule.Mode != "both" && rule.Mode != mode) {
			continue
		}
		for _, name := range rule.Headers {
			if !slices.Contains(names, name) {
				names = append(names, name)
			}
		}
	}
	return names
}
