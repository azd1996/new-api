package model

import (
	"errors"
	"slices"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"golang.org/x/net/http/httpguts"
)

type UpstreamResponseHeaderRule struct {
	Endpoint    string   `json:"endpoint"`
	ChannelType int      `json:"channel_type"`
	Mode        string   `json:"mode"`
	Headers     []string `json:"headers"`
}

func normalizeUpstreamResponseHeaderRules(rules []UpstreamResponseHeaderRule) []UpstreamResponseHeaderRule {
	if rules == nil {
		return nil
	}
	normalized := make([]UpstreamResponseHeaderRule, 0, len(rules))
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

func validateUpstreamResponseHeaderRules(rules []UpstreamResponseHeaderRule) error {
	if len(rules) > 32 {
		return errors.New("too many upstream response header rules")
	}
	for _, rule := range rules {
		if !slices.Contains([]string{"messages", "chat_completions", "responses"}, rule.Endpoint) {
			return errors.New("invalid upstream response header endpoint")
		}
		if _, ok := constant.ChannelTypeNames[rule.ChannelType]; !ok {
			return errors.New("invalid upstream response header channel type")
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
			case "authorization", "cookie", "set-cookie", "api-key", "x-api-key", "x-auth-token", "x-amz-security-token":
				return errors.New("sensitive upstream response header cannot be recorded")
			}
		}
	}
	return nil
}

func serializeUpstreamResponseHeaderRules(rules []UpstreamResponseHeaderRule) (string, []UpstreamResponseHeaderRule, error) {
	rules = normalizeUpstreamResponseHeaderRules(rules)
	if err := validateUpstreamResponseHeaderRules(rules); err != nil {
		return "", nil, err
	}
	if rules == nil {
		return "", nil, nil
	}
	data, err := common.Marshal(rules)
	return string(data), rules, err
}
